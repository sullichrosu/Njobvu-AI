// Tests for public/js/pipelineReorder.js — drag-to-reorder on the pre-processing pipeline list.
//
// The project has no jsdom, so the DOM wiring is exercised against a tiny fake DOM that only
// implements what the module touches (closest, contains, insertBefore, classList, dataset, events).
const PipelineReorder = require('../../public/js/pipelineReorder');

const { moveItem, dropPosition, attach } = PipelineReorder;

// ---------------------------------------------------------------------------------------------
// Minimal fake DOM
// ---------------------------------------------------------------------------------------------
class FakeEventTarget {
    constructor() { this.listeners = {}; }
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
    removeEventListener(type, fn) {
        this.listeners[type] = (this.listeners[type] || []).filter((f) => f !== fn);
    }
}

class FakeElement extends FakeEventTarget {
    constructor(doc, tag, { className = '', stepId, rect } = {}) {
        super();
        this.ownerDocument = doc;
        this.tagName = tag.toUpperCase();
        this.className = className;
        this.dataset = stepId !== undefined ? { stepId } : {};
        this.children = [];
        this.parentNode = null;
        this.draggable = false;
        this.attributes = {};
        this.rect = rect || { top: 0, height: 0, bottom: 0 };
        const self = this;
        this.classList = {
            add(c) { if (!self.classList.contains(c)) self.className = `${self.className} ${c}`.trim(); },
            remove(c) { self.className = self.className.split(/\s+/).filter((x) => x && x !== c).join(' '); },
            contains(c) { return self.className.split(/\s+/).includes(c); },
        };
    }
    setAttribute(k, v) { this.attributes[k] = v; }
    getBoundingClientRect() { return this.rect; }
    appendChild(child) { return this.insertBefore(child, null); }
    insertBefore(child, ref) {
        if (child.parentNode) child.parentNode.removeChild(child);
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx === -1) this.children.push(child); else this.children.splice(idx, 0, child);
        child.parentNode = this;
        return child;
    }
    removeChild(child) {
        this.children = this.children.filter((c) => c !== child);
        child.parentNode = null;
        return child;
    }
    get nextSibling() {
        if (!this.parentNode) return null;
        const sib = this.parentNode.children;
        return sib[sib.indexOf(this) + 1] || null;
    }
    get previousSibling() {
        if (!this.parentNode) return null;
        const sib = this.parentNode.children;
        return sib[sib.indexOf(this) - 1] || null;
    }
    // Supports the selectors the module uses: ".class" and "[data-step-id]".
    matches(selector) {
        if (selector === '[data-step-id]') return this.dataset.stepId !== undefined;
        if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
        throw new Error(`fake DOM: unsupported selector ${selector}`);
    }
    closest(selector) {
        for (let el = this; el; el = el.parentNode) {
            if (el instanceof FakeElement && el.matches(selector)) return el;
        }
        return null;
    }
    contains(other) {
        for (let el = other; el; el = el.parentNode) if (el === this) return true;
        return false;
    }
    querySelectorAll(selector) {
        const out = [];
        const walk = (el) => el.children.forEach((c) => { if (c.matches(selector)) out.push(c); walk(c); });
        walk(this);
        return out;
    }
}

class FakeDocument extends FakeEventTarget {
    createElement(tag) { return new FakeElement(this, tag); }
}

function dispatch(target, type, props = {}) {
    let defaultPrevented = false;
    const event = Object.assign({
        type,
        target,
        preventDefault() { defaultPrevented = true; },
    }, props);
    // Bubble from target up to the list, then the document.
    const path = [];
    for (let el = target; el; el = el.parentNode) path.push(el);
    if (target.ownerDocument) path.push(target.ownerDocument);
    path.forEach((node) => (node.listeners[type] || []).forEach((fn) => fn(event)));
    return { event, defaultPrevented };
}

function fakeDataTransfer() {
    const data = {};
    return {
        setData(k, v) { data[k] = v; },
        getData(k) { return data[k]; },
        effectAllowed: null,
        dropEffect: null,
    };
}

// Builds a list of 3 cards (a, b, c), each 100px tall, each with a handle and a slider.
function buildList() {
    const doc = new FakeDocument();
    const list = new FakeElement(doc, 'ul', { className: 'list-group' });
    const cards = {};
    ['a', 'b', 'c'].forEach((id, i) => {
        const li = new FakeElement(doc, 'li', {
            className: 'list-group-item',
            stepId: id,
            rect: { top: i * 100, height: 100, bottom: i * 100 + 100 },
        });
        const handle = new FakeElement(doc, 'span', { className: 'drag-handle' });
        const slider = new FakeElement(doc, 'input', { className: 'step-param custom-range' });
        li.appendChild(handle);
        li.appendChild(slider);
        list.appendChild(li);
        cards[id] = { li, handle, slider };
    });
    const onReorder = jest.fn();
    const ctl = attach(list, { handleSelector: '.drag-handle', onReorder });
    const indicator = () => list.children.find((c) => c.classList.contains('pipeline-drop-indicator'));
    return { doc, list, cards, onReorder, ctl, indicator };
}

// Simulates the browser sequence for a handle drag of `from` that hovers `over` at clientY.
function startHandleDrag(env, from) {
    dispatch(env.cards[from].handle, 'mousedown', { button: 0 });
    const dataTransfer = fakeDataTransfer();
    // The browser fires dragstart on the draggable ancestor (the card), not the handle.
    dispatch(env.cards[from].li, 'dragstart', { dataTransfer });
    return dataTransfer;
}

// ---------------------------------------------------------------------------------------------
// Pure logic
// ---------------------------------------------------------------------------------------------
describe('PipelineReorder.moveItem', () => {
    const items = ['a', 'b', 'c', 'd'].map((id) => ({ id }));
    const ids = (arr) => arr.map((x) => x.id).join('');

    it('moves an item down, placing it after the target', () => {
        expect(ids(moveItem(items, 'a', 'c', 'after'))).toBe('bcad');
    });

    it('moves an item down, placing it before the target', () => {
        expect(ids(moveItem(items, 'a', 'c', 'before'))).toBe('bacd');
    });

    it('moves an item up, before or after the target', () => {
        expect(ids(moveItem(items, 'd', 'a', 'before'))).toBe('dabc');
        expect(ids(moveItem(items, 'd', 'b', 'after'))).toBe('abdc');
    });

    it('moves to the very end', () => {
        expect(ids(moveItem(items, 'b', 'd', 'after'))).toBe('acdb');
    });

    it('returns null for drops that would not change the order', () => {
        expect(moveItem(items, 'b', 'b', 'before')).toBeNull();
        expect(moveItem(items, 'b', 'c', 'before')).toBeNull(); // already right before c
        expect(moveItem(items, 'b', 'a', 'after')).toBeNull(); // already right after a
    });

    it('returns null for unknown ids or an invalid position', () => {
        expect(moveItem(items, 'x', 'a', 'before')).toBeNull();
        expect(moveItem(items, 'a', 'x', 'before')).toBeNull();
        expect(moveItem(items, 'a', 'c', 'middle')).toBeNull();
    });

    it('does not mutate the input array', () => {
        const copy = items.slice();
        moveItem(items, 'a', 'd', 'after');
        expect(items).toEqual(copy);
    });
});

describe('PipelineReorder.dropPosition', () => {
    const rect = { top: 100, height: 50 };
    it('is "before" in the top half and "after" in the bottom half', () => {
        expect(dropPosition(110, rect)).toBe('before');
        expect(dropPosition(124, rect)).toBe('before');
        expect(dropPosition(125, rect)).toBe('after');
        expect(dropPosition(149, rect)).toBe('after');
    });
});

// ---------------------------------------------------------------------------------------------
// DOM wiring
// ---------------------------------------------------------------------------------------------
describe('PipelineReorder.attach — handle-only dragging', () => {
    it('leaves cards non-draggable until the handle is pressed', () => {
        const env = buildList();
        expect(env.cards.a.li.draggable).toBe(false);
        dispatch(env.cards.a.handle, 'mousedown', { button: 0 });
        expect(env.cards.a.li.draggable).toBe(true);
        expect(env.cards.b.li.draggable).toBe(false);
    });

    it('does not make the card draggable when a slider is pressed', () => {
        const env = buildList();
        dispatch(env.cards.a.slider, 'mousedown', { button: 0 });
        expect(env.cards.a.li.draggable).toBe(false);
    });

    it('ignores right-clicks on the handle', () => {
        const env = buildList();
        dispatch(env.cards.a.handle, 'mousedown', { button: 2 });
        expect(env.cards.a.li.draggable).toBe(false);
    });

    it('turns dragging back off when the handle is released without dragging', () => {
        const env = buildList();
        dispatch(env.cards.a.handle, 'mousedown', { button: 0 });
        dispatch(env.cards.a.handle, 'mouseup');
        expect(env.cards.a.li.draggable).toBe(false);
    });

    it('does not start a reorder for a dragstart that did not begin on the handle', () => {
        const env = buildList();
        // e.g. dragging selected text out of the slider's number box
        dispatch(env.cards.a.slider, 'mousedown', { button: 0 });
        const dt = fakeDataTransfer();
        dispatch(env.cards.a.slider, 'dragstart', { dataTransfer: dt });
        expect(dt.getData('text/plain')).toBeUndefined();
        expect(env.cards.a.li.classList.contains('dragging')).toBe(false);

        // Later dragover/drop on the list must not reorder or show a line.
        const over = dispatch(env.cards.c.li, 'dragover', { clientY: 280 });
        expect(over.defaultPrevented).toBe(false);
        expect(env.indicator()).toBeUndefined();
        dispatch(env.cards.c.li, 'drop', { clientY: 280 });
        expect(env.onReorder).not.toHaveBeenCalled();
    });

    it('starts a drag from the handle and marks the card as dragging', () => {
        const env = buildList();
        const dt = startHandleDrag(env, 'a');
        expect(dt.getData('text/plain')).toBe('a');
        expect(dt.effectAllowed).toBe('move');
        expect(env.cards.a.li.classList.contains('dragging')).toBe(true);
    });
});

describe('PipelineReorder.attach — drop indicator and drop', () => {
    it('shows the line after the hovered card when in its bottom half and reorders on drop', () => {
        const env = buildList();
        startHandleDrag(env, 'a');

        const over = dispatch(env.cards.c.li, 'dragover', { clientY: 280 }); // bottom half of c
        expect(over.defaultPrevented).toBe(true);
        const line = env.indicator();
        expect(line).toBeDefined();
        expect(line.previousSibling).toBe(env.cards.c.li);
        expect(line.attributes['aria-hidden']).toBe('true');

        dispatch(env.cards.c.li, 'drop', { clientY: 280 });
        expect(env.onReorder).toHaveBeenCalledWith('a', 'c', 'after');
        expect(env.indicator()).toBeUndefined();
        expect(env.cards.a.li.classList.contains('dragging')).toBe(false);
        expect(env.cards.a.li.draggable).toBe(false);
    });

    it('shows the line before the hovered card when in its top half', () => {
        const env = buildList();
        startHandleDrag(env, 'c');
        dispatch(env.cards.a.slider, 'dragover', { clientY: 10 }); // over a child of card a
        expect(env.indicator().nextSibling).toBe(env.cards.a.li);
        dispatch(env.cards.a.li, 'drop', { clientY: 10 });
        expect(env.onReorder).toHaveBeenCalledWith('c', 'a', 'before');
    });

    it('moves the single line as the pointer moves instead of adding more', () => {
        const env = buildList();
        startHandleDrag(env, 'a');
        dispatch(env.cards.b.li, 'dragover', { clientY: 180 });
        dispatch(env.cards.c.li, 'dragover', { clientY: 210 });
        dispatch(env.cards.c.li, 'dragover', { clientY: 290 });
        const lines = env.list.children.filter((c) => c.classList.contains('pipeline-drop-indicator'));
        expect(lines).toHaveLength(1);
        expect(lines[0].previousSibling).toBe(env.cards.c.li);
    });

    it('hides the line and ignores the drop for positions that would not move the step', () => {
        const env = buildList();
        startHandleDrag(env, 'b');
        dispatch(env.cards.b.li, 'dragover', { clientY: 150 }); // over itself
        expect(env.indicator()).toBeUndefined();
        dispatch(env.cards.c.li, 'dragover', { clientY: 210 }); // before c == current spot
        expect(env.indicator()).toBeUndefined();
        dispatch(env.cards.a.li, 'dragover', { clientY: 90 }); // after a == current spot
        expect(env.indicator()).toBeUndefined();
        dispatch(env.cards.a.li, 'drop', { clientY: 90 });
        expect(env.onReorder).not.toHaveBeenCalled();
    });

    it('lands at the end when hovering the empty list area below the last card', () => {
        const env = buildList();
        startHandleDrag(env, 'a');
        dispatch(env.list, 'dragover', { clientY: 340 });
        expect(env.indicator().previousSibling).toBe(env.cards.c.li);
        dispatch(env.list, 'drop', { clientY: 340 });
        expect(env.onReorder).toHaveBeenCalledWith('a', 'c', 'after');
    });

    it('hides the line when the drag leaves the list', () => {
        const env = buildList();
        startHandleDrag(env, 'a');
        dispatch(env.cards.c.li, 'dragover', { clientY: 280 });
        expect(env.indicator()).toBeDefined();
        dispatch(env.cards.c.li, 'dragleave', { relatedTarget: null });
        expect(env.indicator()).toBeUndefined();
        dispatch(env.list, 'drop', { clientY: 50 });
        expect(env.onReorder).not.toHaveBeenCalled();
    });

    it('keeps the line when moving between elements inside the list', () => {
        const env = buildList();
        startHandleDrag(env, 'a');
        dispatch(env.cards.c.li, 'dragover', { clientY: 280 });
        dispatch(env.cards.c.li, 'dragleave', { relatedTarget: env.cards.c.slider });
        expect(env.indicator()).toBeDefined();
    });

    it('cleans up when the drag is cancelled (dragend without drop)', () => {
        const env = buildList();
        startHandleDrag(env, 'a');
        dispatch(env.cards.c.li, 'dragover', { clientY: 280 });
        dispatch(env.cards.a.li, 'dragend');
        expect(env.indicator()).toBeUndefined();
        expect(env.cards.a.li.draggable).toBe(false);
        expect(env.cards.a.li.classList.contains('dragging')).toBe(false);
        expect(env.onReorder).not.toHaveBeenCalled();
    });
});

describe('PipelineReorder.attach — keyboard reordering on the handle', () => {
    it('moves a step up/down with the arrow keys', () => {
        const env = buildList();
        const down = dispatch(env.cards.a.handle, 'keydown', { key: 'ArrowDown' });
        expect(down.defaultPrevented).toBe(true);
        expect(env.onReorder).toHaveBeenLastCalledWith('a', 'b', 'after');
        dispatch(env.cards.c.handle, 'keydown', { key: 'ArrowUp' });
        expect(env.onReorder).toHaveBeenLastCalledWith('c', 'b', 'before');
    });

    it('does nothing past either end or for keys on other controls', () => {
        const env = buildList();
        dispatch(env.cards.a.handle, 'keydown', { key: 'ArrowUp' });
        dispatch(env.cards.c.handle, 'keydown', { key: 'ArrowDown' });
        const onSlider = dispatch(env.cards.b.slider, 'keydown', { key: 'ArrowUp' });
        expect(onSlider.defaultPrevented).toBe(false); // sliders keep their own arrow-key behaviour
        expect(env.onReorder).not.toHaveBeenCalled();
    });
});

describe('PipelineReorder.attach — detach', () => {
    it('removes all listeners', () => {
        const env = buildList();
        env.ctl.detach();
        dispatch(env.cards.a.handle, 'mousedown', { button: 0 });
        expect(env.cards.a.li.draggable).toBe(false);
        dispatch(env.cards.a.handle, 'keydown', { key: 'ArrowDown' });
        expect(env.onReorder).not.toHaveBeenCalled();
    });
});

// ---------------------------------------------------------------------------------------------
// Template wiring: guards against the pipeline editor drifting back to whole-card dragging.
// The editor (markup + script) is shared by the Pre-processing and Post-processing pages.
// ---------------------------------------------------------------------------------------------
describe('pipeline editor uses PipelineReorder', () => {
    const fs = require('fs');
    const path = require('path');
    const root = path.join(__dirname, '..', '..');
    const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');
    const partial = read('views', 'includes', 'pipelineEditor.ejs');
    const editor = read('public', 'js', 'pipelineEditor.js');

    it('loads the reorder script before the editor and styles the drop line', () => {
        const reorderTag = partial.indexOf('<script src="/js/pipelineReorder.js"></script>');
        const editorTag = partial.indexOf('<script src="/js/pipelineEditor.js"></script>');
        expect(reorderTag).toBeGreaterThan(-1);
        expect(editorTag).toBeGreaterThan(reorderTag);
        expect(partial).toContain('.pipeline-drop-indicator');
    });

    it('attaches reordering to the list with the handle selector', () => {
        expect(editor).toMatch(/PipelineReorder\.attach\(\$\("pipelineList"\),\s*\{\s*handleSelector:\s*"\.drag-handle"/);
        expect(editor).toMatch(/class="[^"]*\bdrag-handle\b/);
    });

    it('never makes whole cards draggable or binds per-card drag listeners', () => {
        for (const src of [editor, partial]) {
            expect(src).not.toMatch(/\.draggable\s*=\s*true/);
            expect(src).not.toMatch(/li\.addEventListener\("drag(start|over)"/);
            expect(src).not.toMatch(/li\.addEventListener\("drop"/);
        }
    });

    it('both settings pages render the shared editor instead of their own copy', () => {
        const pre = read('views', 'settings', 'preprocessingSettings.ejs');
        const post = read('views', 'settings', 'postprocessingSettings.ejs');
        expect(pre).toMatch(/include\('\.\.\/includes\/pipelineEditor', \{ kind: 'pre'/);
        expect(post).toMatch(/include\('\.\.\/includes\/pipelineEditor', \{ kind: 'post'/);
        for (const page of [pre, post]) {
            expect(page).not.toContain('id="pipelineList"');
            expect(page).not.toContain('const STEP_TYPES');
        }
    });
});
