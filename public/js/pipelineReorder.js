// Drag-to-reorder for the pre-processing pipeline list (views/settings/preprocessingSettings.ejs).
//
// Rules:
//   * A card only becomes draggable while the pointer is pressed on its handle, so sliders, number
//     boxes, selects and text inside the card behave normally instead of dragging the card.
//   * While dragging, a single indicator line is shown where the step will land (before/after the
//     card under the pointer, chosen by the card's vertical midpoint). Drops that would not change
//     the order show no line and do nothing.
//   * The handle is also a keyboard control: ArrowUp / ArrowDown move the step by one.
//
// Listeners are delegated on the list element, so the list can be re-rendered freely without
// re-attaching anything. Loaded as a plain <script> in the browser (window.PipelineReorder) and
// via require() in the Jest tests.
(function (root, factory) {
    if (typeof module === "object" && module.exports) {
        module.exports = factory();
    } else {
        root.PipelineReorder = factory();
    }
})(typeof self !== "undefined" ? self : this, function () {
    "use strict";

    const DRAG_MIME = "text/plain";

    // Returns a new array with the item whose id is draggedId moved before/after targetId,
    // or null when the move is invalid or would leave the order unchanged.
    function moveItem(items, draggedId, targetId, position) {
        if (position !== "before" && position !== "after") return null;
        if (draggedId === targetId) return null;
        const fromIdx = items.findIndex((it) => it.id === draggedId);
        if (fromIdx === -1 || items.findIndex((it) => it.id === targetId) === -1) return null;

        const rest = items.slice();
        const [moved] = rest.splice(fromIdx, 1);
        const targetIdx = rest.findIndex((it) => it.id === targetId);
        rest.splice(position === "before" ? targetIdx : targetIdx + 1, 0, moved);

        const unchanged = rest.every((it, i) => it === items[i]);
        return unchanged ? null : rest;
    }

    // "before" when the pointer is in the top half of the card, "after" otherwise.
    function dropPosition(clientY, rect) {
        return clientY < rect.top + rect.height / 2 ? "before" : "after";
    }

    function closestIn(target, selector, container) {
        if (!target || typeof target.closest !== "function") return null;
        const el = target.closest(selector);
        return el && container.contains(el) ? el : null;
    }

    function attach(list, options) {
        const opts = Object.assign({
            itemSelector: "[data-step-id]",
            handleSelector: ".drag-handle",
            indicatorClass: "pipeline-drop-indicator",
            draggingClass: "dragging",
            onReorder: function () {},
        }, options || {});
        const doc = list.ownerDocument;

        let armed = null;        // item whose handle is pressed (draggable until release/dragend)
        let dragged = null;      // item currently being dragged
        let pending = null;      // { targetId, position } for the current indicator location
        let indicator = null;

        const itemId = (item) => item.dataset.stepId;
        const items = () => Array.prototype.slice.call(list.querySelectorAll(opts.itemSelector));
        const idList = () => items().map((el) => ({ id: itemId(el) }));

        function getIndicator() {
            if (!indicator) {
                indicator = doc.createElement("li");
                indicator.className = opts.indicatorClass;
                indicator.setAttribute("aria-hidden", "true");
            }
            return indicator;
        }

        function hideIndicator() {
            pending = null;
            if (indicator && indicator.parentNode) indicator.parentNode.removeChild(indicator);
        }

        function disarm() {
            if (armed) armed.draggable = false;
            armed = null;
        }

        function cleanup() {
            hideIndicator();
            if (dragged) dragged.classList.remove(opts.draggingClass);
            dragged = null;
            disarm();
        }

        function showIndicator(targetItem, position) {
            const draggedId = itemId(dragged);
            const targetId = itemId(targetItem);
            if (!moveItem(idList(), draggedId, targetId, position)) {
                hideIndicator();
                return;
            }
            pending = { targetId: targetId, position: position };
            const line = getIndicator();
            const ref = position === "before" ? targetItem : targetItem.nextSibling;
            if (line.parentNode !== list || (position === "before" ? line.nextSibling : line.previousSibling) !== targetItem) {
                list.insertBefore(line, ref);
            }
        }

        function onPointerDown(e) {
            disarm();
            if (e.button !== undefined && e.button !== 0) return;
            const handle = closestIn(e.target, opts.handleSelector, list);
            if (!handle) return;
            const item = closestIn(handle, opts.itemSelector, list);
            if (!item) return;
            armed = item;
            item.draggable = true;
        }

        function onPointerUp() {
            // Released without starting a drag: put the card back to non-draggable.
            if (!dragged) disarm();
        }

        function onDragStart(e) {
            const item = closestIn(e.target, opts.itemSelector, list);
            // Only a drag that began on the handle may move a card; anything else (e.g. dragging
            // selected text out of an input) is left to the browser and is not a reorder.
            if (!item || item !== armed || e.target !== item) return;
            dragged = item;
            item.classList.add(opts.draggingClass);
            if (e.dataTransfer) {
                e.dataTransfer.setData(DRAG_MIME, itemId(item));
                e.dataTransfer.effectAllowed = "move";
            }
        }

        function onDragOver(e) {
            if (!dragged) return;
            e.preventDefault();
            if (e.dataTransfer) e.dataTransfer.dropEffect = "move";

            const target = closestIn(e.target, opts.itemSelector, list);
            if (target) {
                showIndicator(target, dropPosition(e.clientY, target.getBoundingClientRect()));
                return;
            }
            if (indicator && e.target === indicator) return; // hovering the line itself: keep it
            // Over the list's empty space (e.g. below the last card): land at the end.
            const all = items();
            const last = all[all.length - 1];
            if (last && e.clientY >= last.getBoundingClientRect().bottom) {
                showIndicator(last, "after");
            }
        }

        function onDragLeave(e) {
            if (!dragged) return;
            const to = e.relatedTarget;
            if (!to || !list.contains(to)) hideIndicator();
        }

        function onDrop(e) {
            if (!dragged) return;
            e.preventDefault();
            const draggedId = itemId(dragged);
            const move = pending;
            cleanup();
            if (move) opts.onReorder(draggedId, move.targetId, move.position);
        }

        function onKeyDown(e) {
            if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
            const handle = closestIn(e.target, opts.handleSelector, list);
            if (!handle) return;
            const item = closestIn(handle, opts.itemSelector, list);
            if (!item) return;
            const all = items();
            const idx = all.indexOf(item);
            const neighbour = e.key === "ArrowUp" ? all[idx - 1] : all[idx + 1];
            e.preventDefault();
            if (!neighbour) return;
            opts.onReorder(itemId(item), itemId(neighbour), e.key === "ArrowUp" ? "before" : "after");
        }

        list.addEventListener("mousedown", onPointerDown);
        list.addEventListener("dragstart", onDragStart);
        list.addEventListener("dragover", onDragOver);
        list.addEventListener("dragleave", onDragLeave);
        list.addEventListener("drop", onDrop);
        list.addEventListener("dragend", cleanup);
        list.addEventListener("keydown", onKeyDown);
        doc.addEventListener("mouseup", onPointerUp);

        return {
            detach: function () {
                cleanup();
                list.removeEventListener("mousedown", onPointerDown);
                list.removeEventListener("dragstart", onDragStart);
                list.removeEventListener("dragover", onDragOver);
                list.removeEventListener("dragleave", onDragLeave);
                list.removeEventListener("drop", onDrop);
                list.removeEventListener("dragend", cleanup);
                list.removeEventListener("keydown", onKeyDown);
                doc.removeEventListener("mouseup", onPointerUp);
            },
        };
    }

    return { moveItem: moveItem, dropPosition: dropPosition, attach: attach };
});
