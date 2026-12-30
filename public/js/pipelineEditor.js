// Shared pipeline editor: the "Add a Step" panel, the pipeline selector (create / rename /
// duplicate / delete named pipelines) and the step list with drag-to-reorder.
//
// Used by the training-side Pre-processing page (kind "pre") and the inference-side
// Post-processing page (kind "post"); markup lives in views/includes/pipelineEditor.ejs.
// One editor per page, so elements are looked up by fixed ids.
//
//   const editor = PipelineEditor.create({ api: ".../preprocessing", kind: "pre" });
//   await editor.ready;
//   editor.selectedPipeline();   // { id, name, kind } or null
//   await editor.save();         // persists the steps exactly as shown
//
// Depends on window.PipelineReorder (public/js/pipelineReorder.js) and window.Paging (public/js/paging.js).
(function (root, factory) {
    if (typeof module === "object" && module.exports) {
        module.exports = factory();
    } else {
        root.PipelineEditor = factory();
    }
})(typeof self !== "undefined" ? self : this, function () {
    "use strict";

    // Param schema per built-in step type: drives the sliders/inputs rendered for each step.
    // Must match utils/preprocessingSteps.js (tests/unit/preprocessingSteps.test.js checks).
    const STEP_TYPES = {
        illumination_normalization: {
            label: "Illumination Normalization",
            fields: [
                { key: "method", label: "Method", type: "select", options: ["clahe", "histogram_equalization"], default: "clahe" },
                { key: "clipLimit", label: "Clip Limit", type: "range", min: 1, max: 10, step: 0.1, default: 2.0 },
                { key: "tileGridSize", label: "Tile Grid Size", type: "range", min: 2, max: 16, step: 1, default: 8 },
            ],
        },
        resize: {
            label: "Resize",
            fields: [
                { key: "width", label: "Width (px)", type: "number", min: 1, max: 8192, default: 640 },
                { key: "height", label: "Height (px)", type: "number", min: 1, max: 8192, default: 640 },
                { key: "keepAspectRatio", label: "Keep Aspect Ratio", type: "checkbox", default: true },
                { key: "interpolation", label: "Interpolation", type: "select", options: ["linear", "nearest", "cubic"], default: "linear" },
            ],
        },
        rotate: {
            label: "Rotate",
            fields: [
                { key: "angle", label: "Angle (degrees)", type: "range", min: -180, max: 180, step: 1, default: 0 },
                { key: "expand", label: "Expand Canvas to Fit", type: "checkbox", default: false },
            ],
        },
        crop: {
            label: "Crop",
            fields: [
                { key: "top", label: "Top (%)", type: "range", min: 0, max: 45, step: 1, default: 0 },
                { key: "bottom", label: "Bottom (%)", type: "range", min: 0, max: 45, step: 1, default: 0 },
                { key: "left", label: "Left (%)", type: "range", min: 0, max: 45, step: 1, default: 0 },
                { key: "right", label: "Right (%)", type: "range", min: 0, max: 45, step: 1, default: 0 },
            ],
        },
        pad: {
            label: "Pad",
            fields: [
                { key: "top", label: "Top (px)", type: "number", min: 0, max: 2048, default: 0 },
                { key: "bottom", label: "Bottom (px)", type: "number", min: 0, max: 2048, default: 0 },
                { key: "left", label: "Left (px)", type: "number", min: 0, max: 2048, default: 0 },
                { key: "right", label: "Right (px)", type: "number", min: 0, max: 2048, default: 0 },
                { key: "mode", label: "Mode", type: "select", options: ["constant", "reflect", "replicate"], default: "constant" },
                { key: "color", label: "Fill Color", type: "color", default: "#000000" },
            ],
        },
        noise: {
            label: "Noise",
            fields: [
                { key: "type", label: "Type", type: "select", options: ["gaussian", "salt_pepper"], default: "gaussian" },
                { key: "amount", label: "Amount", type: "range", min: 0, max: 1, step: 0.01, default: 0.05 },
            ],
        },
    };

    const KIND_LABELS = { pre: "pre-processing", post: "post-processing" };

    function escapeHtml(text) {
        return String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    }

    function defaultParams(type) {
        const params = {};
        (STEP_TYPES[type] ? STEP_TYPES[type].fields : []).forEach((f) => { params[f.key] = f.default; });
        return params;
    }

    async function requestJson(url, options) {
        const res = await fetch(url, options);
        let data = {};
        try {
            data = await res.json();
        } catch (err) {
            data = {};
        }
        if (!res.ok || !data.success) {
            throw new Error(data.error || `Request failed (status ${res.status})`);
        }
        return data;
    }

    function jsonBody(method, body) {
        return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
    }

    function create(options) {
        const API = options.api;
        const KIND = options.kind === "post" ? "post" : "pre";
        const KIND_LABEL = KIND_LABELS[KIND];
        const onSelectionChange = options.onSelectionChange || function () {};
        const storageKey = `njobvu.pipeline.${API}.${KIND}`;
        const $ = (id) => document.getElementById(id);

        let pipelines = [];      // [{ id, name, kind, stepCount, enabledStepCount }]
        let selectedId = null;
        let pipeline = [];       // steps of the selected pipeline
        let customScripts = [];
        let stepCounter = 0;
        let savedSnapshot = "[]";

        // ---- step rendering -------------------------------------------------------------

        function fieldControlHtml(stepId, field, value) {
            const inputId = `step-${stepId}-${field.key}`;
            if (field.type === "select") {
                const opts = field.options.map((o) => `<option value="${o}" ${o === value ? "selected" : ""}>${o}</option>`).join("");
                return `<select class="form-control form-control-sm step-param" id="${inputId}" data-key="${field.key}">${opts}</select>`;
            }
            if (field.type === "checkbox") {
                return `<input type="checkbox" class="step-param" id="${inputId}" data-key="${field.key}" ${value ? "checked" : ""}>`;
            }
            if (field.type === "range") {
                // Slider plus a typed-value box kept in sync with it (see the step-param handler).
                return `
                    <input type="range" class="custom-range step-param" id="${inputId}" data-key="${field.key}"
                        min="${field.min}" max="${field.max}" step="${field.step}" value="${value}">
                    <input type="number" class="form-control form-control-sm mt-1 step-param-number" id="${inputId}-num"
                        data-key="${field.key}" data-slider-id="${inputId}"
                        min="${field.min}" max="${field.max}" step="${field.step}" value="${value}"
                        aria-label="${field.label} value">`;
            }
            if (field.type === "color") {
                return `<input type="color" class="step-param" id="${inputId}" data-key="${field.key}" value="${value}">`;
            }
            return `<input type="number" class="form-control form-control-sm step-param" id="${inputId}" data-key="${field.key}"
                min="${field.min}" max="${field.max}" value="${value}">`;
        }

        function stepFieldsHtml(step) {
            if (step.type === "custom") {
                const script = customScripts.find((s) => s.id === step.scriptId);
                const pythonPath = script && script.pythonPath ? script.pythonPath : "";
                return `
                    <div class="text-muted small mb-1">Custom script: ${escapeHtml(script ? script.name : step.scriptId)}</div>
                    <div class="form-group mb-0">
                        <label class="small mb-0" for="python-path-${step.id}">Python path</label>
                        <input type="text" class="form-control form-control-sm step-python-path" id="python-path-${step.id}"
                            data-script-id="${escapeHtml(step.scriptId)}" maxlength="1024" value="${escapeHtml(pythonPath)}"
                            placeholder="Server default (e.g. /usr/bin/python3)">
                        <small class="form-text text-muted step-python-path-status" aria-live="polite"></small>
                    </div>`;
            }
            const def = STEP_TYPES[step.type];
            if (!def) return "";
            return def.fields.map((field) => `
                <div class="form-group row align-items-center mb-1">
                    <label class="col-6 col-form-label col-form-label-sm mb-0">${field.label}</label>
                    <div class="col-6">${fieldControlHtml(step.id, field, step.params[field.key])}</div>
                </div>
            `).join("");
        }

        function stepLabel(step) {
            if (step.type === "custom") {
                const script = customScripts.find((s) => s.id === step.scriptId);
                return script ? script.name : "Custom Script";
            }
            return STEP_TYPES[step.type] ? STEP_TYPES[step.type].label : step.type;
        }

        function renderPipeline() {
            const list = $("pipelineList");
            const emptyMsg = $("pipelineEmptyMsg");
            list.innerHTML = "";
            emptyMsg.classList.toggle("d-none", pipeline.length > 0 || !selectedId);

            pipeline
                .slice()
                .sort((a, b) => a.order - b.order)
                .forEach((step) => {
                    const li = document.createElement("li");
                    li.className = "list-group-item";
                    // Not draggable by default: PipelineReorder turns this on only while the handle
                    // is pressed, so sliders and other inputs can be dragged without moving the card.
                    li.draggable = false;
                    li.dataset.stepId = step.id;
                    const label = escapeHtml(stepLabel(step));
                    li.innerHTML = `
                        <div class="d-flex justify-content-between align-items-start">
                            <div class="d-flex align-items-center">
                                <span class="mr-2 drag-handle" role="button" tabindex="0" title="Drag to reorder (or use arrow keys)"
                                    aria-label="Reorder ${label}: drag, or press up/down arrow">&#9776;</span>
                                <input type="checkbox" class="mr-2 step-enabled" data-toggle="toggle" data-onstyle="success" data-size="sm" ${step.enabled ? "checked" : ""}>
                                <strong>${label}</strong>
                            </div>
                            <button type="button" class="btn btn-sm btn-outline-danger remove-step-btn" style="border-radius: 0">Remove</button>
                        </div>
                        <div class="mt-2 step-fields">${stepFieldsHtml(step)}</div>
                    `;

                    li.querySelector(".step-enabled").addEventListener("change", (e) => {
                        step.enabled = e.target.checked;
                    });

                    const pathInput = li.querySelector(".step-python-path");
                    if (pathInput) {
                        pathInput.addEventListener("change", () => {
                            saveScriptPythonPath(pathInput.dataset.scriptId, pathInput.value.trim(), li);
                        });
                    }

                    li.querySelector(".remove-step-btn").addEventListener("click", () => {
                        pipeline = pipeline.filter((s) => s.id !== step.id);
                        renderPipeline();
                    });

                    li.querySelectorAll(".step-param").forEach((input) => {
                        const key = input.dataset.key;
                        const eventName = input.type === "checkbox" ? "change" : "input";
                        const numberBox = li.querySelector(`#${input.id}-num`);
                        input.addEventListener(eventName, (e) => {
                            let value = e.target.type === "checkbox" ? e.target.checked : e.target.value;
                            if (e.target.type === "range" || e.target.type === "number") {
                                value = parseFloat(value);
                                // An emptied or half-typed number box is NaN; keep the last good
                                // value instead of saving null (which used to fail the whole job).
                                if (Number.isNaN(value)) return;
                                if (input.type === "range" && numberBox) numberBox.value = value;
                            }
                            step.params[key] = value;
                        });
                        if (input.type === "number") {
                            // On commit, clamp to the field's range and show the value actually used.
                            input.addEventListener("change", () => {
                                const min = parseFloat(input.min);
                                const max = parseFloat(input.max);
                                let typed = parseFloat(input.value);
                                if (Number.isNaN(typed)) typed = step.params[key];
                                if (!Number.isNaN(min)) typed = Math.max(min, typed);
                                if (!Number.isNaN(max)) typed = Math.min(max, typed);
                                input.value = typed;
                                step.params[key] = typed;
                            });
                        }
                    });

                    // Typed values for sliders: update the slider live while typing (when the number
                    // is in range), and clamp/snap to min/max on commit so out-of-range or empty text
                    // can never reach the saved pipeline.
                    li.querySelectorAll(".step-param-number").forEach((box) => {
                        const slider = li.querySelector(`#${box.dataset.sliderId}`);
                        const key = box.dataset.key;
                        const min = parseFloat(box.min);
                        const max = parseFloat(box.max);

                        box.addEventListener("input", () => {
                            const typed = parseFloat(box.value);
                            if (Number.isNaN(typed) || typed < min || typed > max) return;
                            slider.value = typed;
                            step.params[key] = typed;
                        });
                        box.addEventListener("change", () => {
                            let typed = parseFloat(box.value);
                            if (Number.isNaN(typed)) typed = parseFloat(slider.value);
                            typed = Math.min(max, Math.max(min, typed));
                            box.value = typed;
                            slider.value = typed;
                            step.params[key] = typed;
                        });
                    });

                    list.appendChild(li);
                });

            if (window.jQuery && jQuery.fn.bootstrapToggle) {
                jQuery('#pipelineList input[data-toggle="toggle"]').bootstrapToggle();
            }
        }

        function reorderPipeline(draggedId, targetId, position) {
            const ordered = pipeline.slice().sort((a, b) => a.order - b.order);
            const moved = PipelineReorder.moveItem(ordered, draggedId, targetId, position);
            if (!moved) return;
            moved.forEach((s, i) => { s.order = i; });
            pipeline = moved;
            renderPipeline();
            // Keep keyboard focus on the moved step's handle so arrow keys can keep moving it.
            const handle = document.querySelector(`#pipelineList [data-step-id="${CSS.escape(draggedId)}"] .drag-handle`);
            if (handle && document.activeElement === document.body) handle.focus();
        }

        function addStep(type, scriptId) {
            if (!selectedId) return;
            stepCounter += 1;
            pipeline.push({
                id: `new-${Date.now()}-${stepCounter}`,
                type: type,
                scriptId: type === "custom" ? scriptId : undefined,
                enabled: true,
                order: pipeline.length,
                params: type === "custom" ? {} : defaultParams(type),
            });
            renderPipeline();
        }

        // The interpreter belongs to the script, so steps that share a script share its path;
        // saving one re-renders the rest with the stored value.
        async function saveScriptPythonPath(scriptId, pythonPath, li) {
            const script = customScripts.find((s) => s.id === scriptId);
            if (!script) return;
            const statusEl = li.querySelector(".step-python-path-status");
            statusEl.textContent = "Saving...";
            try {
                const data = await requestJson(
                    `${API}/scripts/${encodeURIComponent(scriptId)}/python-path`,
                    jsonBody("PUT", { pythonPath }),
                );
                script.pythonPath = data.pythonPath;
                renderPipeline();
            } catch (err) {
                statusEl.textContent = "";
                alert("Could not save Python path.\nReason: " + err.message);
                li.querySelector(".step-python-path").value = script.pythonPath || "";
            }
        }

        function renderCustomScriptOptions() {
            const select = $("customScriptSelect");
            const addBtn = $("addCustomStepBtn");
            if (customScripts.length === 0) {
                select.innerHTML = '<option value="" disabled selected>No custom scripts uploaded</option>';
                addBtn.disabled = true;
                return;
            }
            select.innerHTML = customScripts.map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)}</option>`).join("");
            addBtn.disabled = !selectedId;
        }

        function serializePipeline() {
            return pipeline
                .slice()
                .sort((a, b) => a.order - b.order)
                .map((step, index) => ({
                    id: String(step.id).startsWith("new-") ? undefined : step.id,
                    type: step.type,
                    scriptId: step.type === "custom" ? step.scriptId : undefined,
                    enabled: step.enabled,
                    order: index,
                    params: step.params,
                }));
        }

        function isDirty() {
            return !!selectedId && JSON.stringify(serializePipeline()) !== savedSnapshot;
        }

        // ---- pipeline selector ----------------------------------------------------------

        function selectedPipeline() {
            return pipelines.find((p) => p.id === selectedId) || null;
        }

        function renderSelector() {
            const select = $("pipelineSelect");
            const none = pipelines.length === 0;
            select.innerHTML = none
                ? `<option value="">No ${KIND_LABEL} pipelines yet</option>`
                : pipelines.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`).join("");
            select.disabled = none;
            if (selectedId) select.value = selectedId;
            ["renamePipelineBtn", "duplicatePipelineBtn", "deletePipelineBtn", "savePipelineBtn", "addStepBtn"]
                .forEach((id) => { const el = $(id); if (el) el.disabled = none; });
            $("pipelineNoneMsg").classList.toggle("d-none", !none);
            renderCustomScriptOptions();
        }

        function rememberSelection() {
            try {
                if (selectedId) localStorage.setItem(storageKey, selectedId);
                else localStorage.removeItem(storageKey);
            } catch (err) { /* storage disabled: selection just isn't remembered */ }
        }

        function preferredSelection() {
            const fromUrl = new URLSearchParams(window.location.search).get("pipelineId");
            let stored = null;
            try { stored = localStorage.getItem(storageKey); } catch (err) { stored = null; }
            return fromUrl || stored;
        }

        /**
         * Loads the pipeline list and the steps of `wantedId` (or the remembered / first one).
         * Steps on screen are replaced, so callers must check isDirty() first.
         */
        async function load(wantedId) {
            const query = new URLSearchParams({ kind: KIND });
            // Paged on the server; a dropdown needs them all, so fetch page by page.
            pipelines = await window.Paging.fetchAll(`${API}/pipelines?${query}`, "pipelines");
            const target = [wantedId, preferredSelection()].find((id) => id && pipelines.some((p) => p.id === id))
                || (pipelines[0] && pipelines[0].id) || null;
            if (target) query.set("pipelineId", target);
            const data = await requestJson(`${API}?${query}`);

            selectedId = data.pipelineId;
            pipeline = (data.pipeline || []).map((step) => ({
                id: step.id,
                type: step.type,
                scriptId: step.scriptId,
                enabled: !!step.enabled,
                order: step.order,
                params: Object.assign(defaultParams(step.type), step.params || {}),
            }));
            customScripts = data.customScripts || [];
            savedSnapshot = JSON.stringify(serializePipeline());
            rememberSelection();
            renderSelector();
            renderPipeline();
            onSelectionChange(selectedPipeline());
        }

        function confirmDiscard() {
            return !isDirty() || confirm("This pipeline has unsaved changes. Discard them?");
        }

        function askName(message, initial) {
            const raw = prompt(message, initial || "");
            if (raw === null) return null;
            const name = raw.trim();
            if (!name) {
                alert("A pipeline name can't be empty.");
                return null;
            }
            return name;
        }

        async function createNew(copyFrom) {
            if (!confirmDiscard()) return;
            const base = copyFrom ? `${selectedPipeline().name} (copy)` : "";
            const name = askName(copyFrom ? "Name for the copy:" : `Name for the new ${KIND_LABEL} pipeline:`, base);
            if (!name) return;
            try {
                const body = { name, kind: KIND };
                if (copyFrom) body.copyFrom = copyFrom;
                const data = await requestJson(`${API}/pipelines`, jsonBody("POST", body));
                await load(data.pipeline.id);
                setStatus(`Created "${data.pipeline.name}".`);
            } catch (err) {
                alert("Could not create the pipeline.\nReason: " + err.message);
            }
        }

        async function renameSelected() {
            const current = selectedPipeline();
            if (!current) return;
            const name = askName("New name for this pipeline:", current.name);
            if (!name || name === current.name) return;
            try {
                const data = await requestJson(`${API}/pipelines/${encodeURIComponent(current.id)}`, jsonBody("PATCH", { name }));
                current.name = data.pipeline.name;
                renderSelector();
                onSelectionChange(current);
                setStatus(`Renamed to "${current.name}".`);
            } catch (err) {
                alert("Could not rename the pipeline.\nReason: " + err.message);
            }
        }

        async function deleteSelected() {
            const current = selectedPipeline();
            if (!current) return;
            if (!confirm(`Delete the pipeline "${current.name}"? Images it already produced are kept.`)) return;
            try {
                await requestJson(`${API}/pipelines/${encodeURIComponent(current.id)}`, { method: "DELETE" });
                selectedId = null;
                savedSnapshot = "[]";
                pipeline = [];
                await load(null);
                setStatus(`Deleted "${current.name}".`);
            } catch (err) {
                alert("Could not delete the pipeline.\nReason: " + err.message);
            }
        }

        function setStatus(text) {
            const el = $("pipelineStatus");
            if (el) el.textContent = text;
        }

        // Saves the steps exactly as shown and reloads the server's normalized copy.
        async function save() {
            if (!selectedId) throw new Error(`Create or select a ${KIND_LABEL} pipeline first`);
            await requestJson(
                `${API}/pipelines/${encodeURIComponent(selectedId)}/steps`,
                jsonBody("PUT", { pipeline: serializePipeline() }),
            );
            await load(selectedId);
        }

        async function uploadCustomScript() {
            const fileInput = $("customScriptUpload");
            const file = fileInput.files[0];
            const progress = $("uploadProgress");
            if (!file) {
                alert("Choose a .py file to upload first.");
                return;
            }
            const formData = new FormData();
            formData.append("script", file);
            progress.textContent = "Uploading...";
            try {
                const data = await requestJson(`${API}/scripts`, { method: "POST", body: formData });
                customScripts.push(data.script);
                renderCustomScriptOptions();
                fileInput.value = "";
                progress.textContent = "Uploaded " + data.script.name;
            } catch (err) {
                progress.textContent = "";
                alert("Could not upload custom script.\nReason: " + err.message);
            }
        }

        // ---- wiring ---------------------------------------------------------------------

        $("addStepBtn").addEventListener("click", () => addStep($("stepTypeSelect").value));
        $("addCustomStepBtn").addEventListener("click", () => {
            const scriptId = $("customScriptSelect").value;
            if (scriptId) addStep("custom", scriptId);
        });
        $("uploadScriptBtn").addEventListener("click", uploadCustomScript);
        $("savePipelineBtn").addEventListener("click", async () => {
            setStatus("Saving...");
            try {
                await save();
                setStatus("Pipeline saved.");
            } catch (err) {
                setStatus("");
                alert("Could not save pipeline.\nReason: " + err.message);
            }
        });
        $("pipelineSelect").addEventListener("change", async (e) => {
            const wanted = e.target.value;
            if (!confirmDiscard()) {
                e.target.value = selectedId;
                return;
            }
            try {
                await load(wanted);
                setStatus("");
            } catch (err) {
                alert("Could not load that pipeline.\nReason: " + err.message);
            }
        });
        $("newPipelineBtn").addEventListener("click", () => createNew(null));
        $("duplicatePipelineBtn").addEventListener("click", () => selectedId && createNew(selectedId));
        $("renamePipelineBtn").addEventListener("click", renameSelected);
        $("deletePipelineBtn").addEventListener("click", deleteSelected);
        window.addEventListener("beforeunload", (e) => {
            if (isDirty()) {
                e.preventDefault();
                e.returnValue = "";
            }
        });

        PipelineReorder.attach($("pipelineList"), { handleSelector: ".drag-handle", onReorder: reorderPipeline });

        const ready = load(null).catch((err) => {
            const errBox = $("pipelineLoadError");
            errBox.classList.remove("d-none");
            errBox.textContent = "Could not load the saved pipelines. " + err.message;
            renderSelector();
            renderPipeline();
        });

        return {
            ready,
            kind: KIND,
            selectedPipeline,
            save,
            isDirty,
            reload: () => load(selectedId),
        };
    }

    return { create, STEP_TYPES, defaultParams, escapeHtml };
});
