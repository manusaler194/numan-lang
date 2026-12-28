/**
 * Transactional browser runtime bridge for Volt Wasm modules.
 * Features:
 *   - Atomic event transactions with state snapshot & rollback (I1)
 *   - Buffered DOM command flush per event (I3 minimal)
 *   - Between-event precise copying GC trigger (I2)
 *   - Undo/Redo history stack (I5)
 *   - Session event recording for deterministic replay (I6)
 *   - Node ID free-list (zero leaks, zero indexOf) (D4)
 *   - Real DOM mount/unmount for UI `if` blocks (D6)
 */
export async function mountVolt(wasmUrl, rootElement, options = {}) {
  const resp = await fetch(wasmUrl);
  const bytes = new Uint8Array(await resp.arrayBuffer());
  return mountVoltBytes(bytes, rootElement, options);
}

export async function mountVoltBytes(wasmBytes, rootElement, options = {}) {
  const nodes = [rootElement];
  const nodeChildren = new Map([[0, []]]);
  const freeNodeIds = [];
  const slots = [];       // text/f64/str slots
  const ifSlots = [];     // { anchor, container, childrenIds, visible }
  const forSlots = [];    // { id, nodeId }
  const attrSlots = [];   // { el, key }

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let memory = null;
  let exports = null;

  let buffering = false;
  let domQueue = [];
  let lastPanic = null;

  let undoStack = [];
  let redoStack = [];
  let historyLimit = 0;
  const replayLog = [];

  const onPanic = options.onPanic || ((info) => console.error(`Volt panic: ${info.message}`));
  const onEvent = options.onEvent || null;

  // Capability allowlist (I8): when options.allow is set (e.g. "network:api.example.com storage"),
  // enforce host-side network & storage permissions.
  const hasPolicy = options.allow !== undefined && options.allow !== null;
  const allowTokens = hasPolicy
    ? (Array.isArray(options.allow) ? options.allow : String(options.allow).trim().split(/\s+/).filter(Boolean))
    : [];
  const allowStorage = !hasPolicy || allowTokens.includes('storage') || allowTokens.includes('*');
  const allowedNetworkHosts = allowTokens
    .filter((t) => t === 'network' || t.startsWith('network:'))
    .map((t) => (t === 'network' ? '*' : t.slice('network:'.length).toLowerCase()));
  const isNetworkAllowed = (urlStr) => {
    if (!hasPolicy || allowTokens.includes('*') || allowedNetworkHosts.includes('*')) return true;
    try {
      const host = new URL(urlStr, typeof location !== 'undefined' ? location.href : 'https://localhost').hostname.toLowerCase();
      return allowedNetworkHosts.includes(host);
    } catch {
      return false;
    }
  };

  const allocNode = (node) => {
    let id;
    if (freeNodeIds.length > 0) {
      id = freeNodeIds.pop();
      nodes[id] = node;
    } else {
      id = nodes.length;
      nodes.push(node);
    }
    nodeChildren.set(id, []);
    return id;
  };

  const releaseSubtree = (id) => {
    const kids = nodeChildren.get(id);
    if (kids) {
      for (const cid of kids) releaseSubtree(cid);
      nodeChildren.delete(id);
    }
    nodes[id] = null;
    freeNodeIds.push(id);
  };

  const readStr = (ptr, len) => {
    const bufLen = memory.buffer.byteLength;
    if (ptr < 0 || len < 0 || ptr + len > bufLen) {
      lastPanic = { code: 1, line: 0, message: `Memory read out of bounds (${ptr}+${len} > ${bufLen})` };
      throw new Error(lastPanic.message);
    }
    return decoder.decode(new Uint8Array(memory.buffer, ptr, len));
  };
  const readLenStr = (ptr) => {
    const bufLen = memory.buffer.byteLength;
    if (ptr < 0 || ptr + 4 > bufLen) {
      lastPanic = { code: 1, line: 0, message: `Memory read out of bounds (${ptr}+4 > ${bufLen})` };
      throw new Error(lastPanic.message);
    }
    const len = new DataView(memory.buffer).getInt32(ptr, true);
    return readStr(ptr + 4, len);
  };
  const writeLenStr = (text) => {
    const bytes = encoder.encode(text);
    const ptr = exports.__volt_alloc(4 + bytes.length);
    new DataView(memory.buffer).setInt32(ptr, bytes.length, true);
    new Uint8Array(memory.buffer, ptr + 4, bytes.length).set(bytes);
    return ptr;
  };

  const enqueue = (op) => {
    if (buffering) domQueue.push(op);
    else op();
  };

  const takeSnapshot = () => {
    const globalsBuf = exports.__volt_get_globals_buf();
    const globalsSize = exports.__volt_get_globals_size();
    exports.__volt_save_globals();
    const fromBase = exports.__volt_get_from_base();
    const heapPtr = exports.__volt_get_heap_ptr();
    const used = Math.max(0, heapPtr - fromBase);
    return {
      fromBase,
      heapPtr,
      globals: new Uint8Array(memory.buffer, globalsBuf, globalsSize).slice(),
      heap: used > 0 ? new Uint8Array(memory.buffer, fromBase, used).slice() : new Uint8Array(0)
    };
  };

  const restoreSnapshot = (snap) => {
    const globalsBuf = exports.__volt_get_globals_buf();
    new Uint8Array(memory.buffer, globalsBuf, snap.globals.length).set(snap.globals);
    if (snap.heap.length > 0) {
      new Uint8Array(memory.buffer, snap.fromBase, snap.heap.length).set(snap.heap);
    }
    exports.__volt_set_from_base(snap.fromBase);
    exports.__volt_set_heap_ptr(snap.heapPtr);
    exports.__volt_restore_globals();
  };

  const flushDom = () => {
    const q = domQueue;
    const cmdLen = typeof exports.__volt_get_cmd_len === 'function' ? exports.__volt_get_cmd_len() : 0;
    const cmdBase = cmdLen > 0 ? exports.__volt_get_cmd_buf() : 0;
    const dv = cmdLen > 0 ? new DataView(memory.buffer, cmdBase, cmdLen) : null;

    // Pre-validate all binary DOM attribute writes before mutating any DOM node
    if (dv) {
      let vPos = 0;
      while (vPos < cmdLen) {
        const op = dv.getUint8(vPos);
        const slotId = dv.getInt32(vPos + 1, true);
        if (op === 4) { // SET_ATTR_STR
          const s = attrSlots[slotId];
          if (s) {
            const val = readLenStr(dv.getInt32(vPos + 5, true));
            assertSafeAttr(s.key, val);
          }
          vPos += 9;
        } else if (op === 5) { // SET_ATTR_I32
          const s = attrSlots[slotId];
          if (s) assertSafeAttr(s.key, String(dv.getInt32(vPos + 5, true)));
          vPos += 9;
        } else if (op === 2) {
          vPos += 13;
        } else if (op === 1 || op === 3 || op === 6) {
          vPos += 9;
        } else {
          break;
        }
      }
    }

    domQueue = [];
    buffering = false;
    for (let i = 0; i < q.length; i++) q[i]();
    if (dv) {
      let pos = 0;
      while (pos < cmdLen) {
        const op = dv.getUint8(pos);
        const slotId = dv.getInt32(pos + 1, true);
        if (op === 1) { // SET_TEXT_I32
          const node = slots[slotId];
          if (node) node.nodeValue = String(dv.getInt32(pos + 5, true));
          pos += 9;
        } else if (op === 2) { // SET_TEXT_F64
          const node = slots[slotId];
          if (node) node.nodeValue = Number(dv.getFloat64(pos + 5, true).toFixed(4)).toString();
          pos += 13;
        } else if (op === 3) { // SET_TEXT_STR
          const node = slots[slotId];
          if (node) node.nodeValue = readLenStr(dv.getInt32(pos + 5, true));
          pos += 9;
        } else if (op === 4) { // SET_ATTR_STR
          const s = attrSlots[slotId];
          if (s) {
            const val = readLenStr(dv.getInt32(pos + 5, true));
            if (s.key === 'value' && 'value' in s.el) {
              if (s.el.value !== val) s.el.value = val;
            } else {
              s.el.setAttribute(s.key, val);
            }
          }
          pos += 9;
        } else if (op === 5) { // SET_ATTR_I32
          const s = attrSlots[slotId];
          const val = dv.getInt32(pos + 5, true);
          if (s) {
            if (s.key === 'disabled' || s.key === 'checked') s.el[s.key] = Boolean(val);
            else s.el.setAttribute(s.key, String(val));
          }
          pos += 9;
        } else if (op === 6) { // SET_IF
          const s = ifSlots[slotId];
          const show = Boolean(dv.getInt32(pos + 5, true));
          if (s && show !== s.visible) {
            s.visible = show;
            const target = s.detached || s.wrapper;
            if (!show) {
              if (!s.anchor.parentNode && target.parentNode) target.parentNode.insertBefore(s.anchor, target);
              if (target.parentNode) target.parentNode.removeChild(target);
            } else if (s.anchor.parentNode) {
              s.anchor.parentNode.insertBefore(target, s.anchor.nextSibling);
              s.anchor.parentNode.removeChild(s.anchor);
            }
          }
          pos += 9;
        } else {
          break;
        }
      }
      exports.__volt_reset_cmd_buf();
    }
  };

  const syncAllBuffered = () => {
    buffering = true;
    domQueue = [];
    if (typeof exports.__volt_reset_cmd_buf === 'function') exports.__volt_reset_cmd_buf();
    exports.__volt_sync_all();
    flushDom();
  };

  const maybeCollectGarbage = () => {
    const fromBase = exports.__volt_get_from_base();
    const heapPtr = exports.__volt_get_heap_ptr();
    const used = heapPtr - fromBase;
    const semiSize = typeof exports.__volt_get_semi_size === 'function' ? exports.__volt_get_semi_size() : 32768;
    if (used >= semiSize / 2) {
      exports.__volt_gc();
    }
  };

  const runTransaction = (label, fn, rawArgs = [], recordHistory = true) => {
    const snap = takeSnapshot();
    lastPanic = null;
    buffering = true;
    domQueue = [];
    if (typeof exports.__volt_reset_cmd_buf === 'function') exports.__volt_reset_cmd_buf();
    try {
      const result = fn();
      flushDom();
      if (recordHistory && historyLimit > 0 && label !== '__undo__' && label !== '__redo__') {
        undoStack.push(snap);
        if (undoStack.length > historyLimit) undoStack.shift();
        redoStack = [];
        syncAllBuffered();
      }
      if (label !== '__init__' && label !== '__undo__' && label !== '__redo__') {
        replayLog.push({ fn: label, args: rawArgs });
      }
      maybeCollectGarbage();
      if (onEvent) onEvent({ ok: true, fn: label, args: rawArgs });
      return { ok: true, result };
    } catch (err) {
      // Transactional rollback: discard DOM queue and restore Wasm state byte-for-byte
      domQueue = [];
      buffering = false;
      if (typeof exports.__volt_reset_cmd_buf === 'function') exports.__volt_reset_cmd_buf();
      restoreSnapshot(snap);
      const info = lastPanic || { code: 0, line: 0, message: err?.message || String(err) };
      onPanic(info);
      if (onEvent) onEvent({ ok: false, fn: label, args: rawArgs, error: info });
      return { ok: false, error: info };
    }
  };

  const doUndo = () => {
    if (undoStack.length === 0) return;
    const current = takeSnapshot();
    const prev = undoStack.pop();
    redoStack.push(current);
    restoreSnapshot(prev);
    syncAllBuffered();
  };

  const doRedo = () => {
    if (redoStack.length === 0) return;
    const current = takeSnapshot();
    const next = redoStack.pop();
    undoStack.push(current);
    restoreSnapshot(next);
    syncAllBuffered();
  };

  const fnIdxToName = new Map();

  const BLOCKED_TAGS = new Set([
    'script', 'iframe', 'object', 'embed', 'base',
    'meta', 'link', 'style', 'template', 'foreignobject',
    'applet', 'frame', 'frameset'
  ]);
  const URL_ATTRS = new Set([
    'href', 'src', 'action', 'formaction',
    'xlink:href', 'data', 'poster', 'cite', 'background',
    'srcset', 'ping'
  ]);
  const SAFE_BOOL_PROPS = new Set([
    'checked', 'disabled', 'selected', 'readOnly', 'readonly',
    'required', 'multiple', 'hidden', 'open', 'value'
  ]);

  const decodeCssEscapes = (css) =>
    String(css).replace(/\\([0-9a-fA-F]{1,6})\s?/g, (_, hex) => {
      const cp = parseInt(hex, 16);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    });

  const assertSafeCss = (rawCss) => {
    const decoded = decodeCssEscapes(rawCss);
    const normCss = decoded.replace(/[\x00-\x20\x7f]+/g, '');
    if (
      /url\s*\(\s*['"]?\s*(?:javascript|vbscript):/i.test(decoded) ||
      /url\(['"]?(?:javascript|vbscript):/i.test(normCss) ||
      /@import\b/i.test(decoded) ||
      /expression\s*\(/i.test(decoded) ||
      /\bbehavior\s*:/i.test(decoded)
    ) {
      lastPanic = { code: 6, line: 0, message: 'Security policy blocked unsafe directive or URL in style' };
      throw new Error(lastPanic.message);
    }
    const urlRe = /url\s*\(\s*['"]?([^)'"]+)['"]?\s*\)/gi;
    let m;
    while ((m = urlRe.exec(decoded)) !== null) {
      const target = m[1].trim();
      if (/^(?:https?:)?\/\//i.test(target) && !isNetworkAllowed(target)) {
        lastPanic = { code: 6, line: 0, message: `Security policy blocked external CSS URL '${target}'` };
        throw new Error(lastPanic.message);
      }
    }
  };

  const assertSafeTag = (tag) => {
    if (BLOCKED_TAGS.has(tag.toLowerCase())) {
      lastPanic = { code: 6, line: 0, message: `Security policy blocked unsafe element <${tag}>` };
      throw new Error(lastPanic.message);
    }
  };

  const assertSafeAttr = (key, val) => {
    const k = key.toLowerCase();
    if (k.startsWith('on') || k === 'srcdoc') {
      lastPanic = { code: 6, line: 0, message: `Security policy blocked unsafe attribute '${key}'` };
      throw new Error(lastPanic.message);
    }
    if (k === 'style') {
      assertSafeCss(val);
      return;
    }
    const normalizedVal = String(val).replace(/[\x00-\x20\x7f]+/g, '');
    const schemeMatch = URL_ATTRS.has(k) && normalizedVal.match(/^(?:(javascript|vbscript):|(data:text\/html|data:image\/svg\+xml)[,;])/i);
    if (schemeMatch) {
      const scheme = (schemeMatch[1] || schemeMatch[2]).toLowerCase();
      lastPanic = { code: 6, line: 0, message: `Security policy blocked ${scheme}: URL in '${key}'` };
      throw new Error(lastPanic.message);
    }
  };

  const env = {
    create_el(ptr, len) {
      const tag = readStr(ptr, len);
      assertSafeTag(tag);
      const el = document.createElement(tag);
      return allocNode(el);
    },
    set_attr(elId, kPtr, kLen, vPtr, vLen) {
      const el = nodes[elId];
      const k = readStr(kPtr, kLen);
      const v = readStr(vPtr, vLen);
      assertSafeAttr(k, v);
      enqueue(() => el?.setAttribute(k, v));
    },
    append(parentId, childId) {
      const parent = nodes[parentId];
      const child = nodes[childId];
      const kids = nodeChildren.get(parentId);
      if (kids) kids.push(childId);
      enqueue(() => {
        if (!parent || !child) return;
        parent.appendChild(child);
      });
    },
    create_text(ptr, len) {
      return allocNode(document.createTextNode(readStr(ptr, len)));
    },
    create_slot(slotId, initVal) {
      const node = document.createTextNode(String(initVal));
      slots[slotId] = node;
      return allocNode(node);
    },
    update_slot(slotId, val) {
      const node = slots[slotId];
      enqueue(() => { if (node) node.nodeValue = String(val); });
    },
    create_slot_f64(slotId, initVal) {
      const node = document.createTextNode(Number(initVal.toFixed(4)).toString());
      slots[slotId] = node;
      return allocNode(node);
    },
    update_slot_f64(slotId, val) {
      const node = slots[slotId];
      enqueue(() => { if (node) node.nodeValue = Number(val.toFixed(4)).toString(); });
    },
    create_slot_str(slotId, strPtr) {
      const node = document.createTextNode(readLenStr(strPtr));
      slots[slotId] = node;
      return allocNode(node);
    },
    update_slot_str(slotId, strPtr) {
      const text = readLenStr(strPtr);
      const node = slots[slotId];
      enqueue(() => { if (node) node.nodeValue = text; });
    },
    create_if_slot(slotId, initVisible) {
      // Real DOM mount/unmount (D6): children live in `container` (off-DOM when hidden)
      const wrapper = document.createElement('span');
      wrapper.style.display = 'contents';
      const anchor = document.createComment(`volt-if-${slotId}`);
      const id = allocNode(wrapper);
      ifSlots[slotId] = { wrapper, anchor, visible: Boolean(initVisible), mounted: true };
      if (!initVisible) {
        ifSlots[slotId].mounted = false;
        // Return a detached DocumentFragment-like wrapper; on mount we attach its children
        const detached = document.createElement('span');
        detached.style.display = 'contents';
        ifSlots[slotId].detached = detached;
        nodes[id] = detached;
      }
      return id;
    },
    update_if_slot(slotId, visible) {
      const s = ifSlots[slotId];
      if (!s) return;
      const show = Boolean(visible);
      enqueue(() => {
        if (show === s.visible) return;
        s.visible = show;
        const target = s.detached || s.wrapper;
        if (!show) {
          // Unmount children from the real DOM using comment anchor
          if (!s.anchor.parentNode && target.parentNode) {
            target.parentNode.insertBefore(s.anchor, target);
          }
          if (target.parentNode) target.parentNode.removeChild(target);
        } else {
          // Remount right after the comment anchor
          if (s.anchor.parentNode) {
            s.anchor.parentNode.insertBefore(target, s.anchor.nextSibling);
            s.anchor.parentNode.removeChild(s.anchor);
          }
        }
      });
    },
    create_for_slot(slotId) {
      const el = document.createElement('span');
      el.style.display = 'contents';
      const id = allocNode(el);
      forSlots[slotId] = { el, id };
      return id;
    },
    clear_for_slot(slotId) {
      const slot = forSlots[slotId];
      if (!slot) return 0;
      const kids = nodeChildren.get(slot.id) || [];
      for (const cid of kids) releaseSubtree(cid);
      nodeChildren.set(slot.id, []);
      enqueue(() => { slot.el.textContent = ''; });
      return slot.id;
    },
    register_attr_slot(elId, slotId, kPtr, kLen) {
      attrSlots[slotId] = { el: nodes[elId], key: readStr(kPtr, kLen) };
    },
    update_attr_str(slotId, strPtr) {
      const slot = attrSlots[slotId];
      if (!slot) return;
      const val = readLenStr(strPtr);
      assertSafeAttr(slot.key, val);
      enqueue(() => {
        if (slot.key === 'value' && 'value' in slot.el) {
          if (slot.el.value !== val) slot.el.value = val;
        } else {
          slot.el.setAttribute(slot.key, val);
        }
      });
    },
    update_attr_i32(slotId, val) {
      const slot = attrSlots[slotId];
      if (!slot) return;
      enqueue(() => {
        if (slot.key === 'disabled' || slot.key === 'checked') {
          slot.el[slot.key] = Boolean(val);
        } else {
          slot.el.setAttribute(slot.key, String(val));
        }
      });
    },
    on_click(elId, fnIdx) {
      nodes[elId].addEventListener('click', () => {
        const name = fnIdxToName.get(fnIdx) || `__fn_${fnIdx}`;
        runTransaction(name, () => exports[`__fn_${fnIdx}`](), []);
      });
    },
    on_click_arg(elId, fnIdx, arg0) {
      nodes[elId].addEventListener('click', () => {
        const name = fnIdxToName.get(fnIdx) || `__fn_${fnIdx}`;
        runTransaction(name, () => exports[`__fn_${fnIdx}`](arg0), [arg0]);
      });
    },
    on_input(elId, fnIdx) {
      nodes[elId].addEventListener('input', (e) => {
        const text = e.target.value;
        const name = fnIdxToName.get(fnIdx) || `__fn_${fnIdx}`;
        runTransaction(name, () => {
          const ptr = writeLenStr(text);
          exports[`__fn_${fnIdx}`](ptr);
        }, [text], false);
      });
    },
    on_submit(elId, fnIdx) {
      nodes[elId].addEventListener('submit', (e) => {
        e.preventDefault();
        const name = fnIdxToName.get(fnIdx) || `__fn_${fnIdx}`;
        runTransaction(name, () => exports[`__fn_${fnIdx}`](), []);
      });
    },
    create_text_str(strPtr) {
      return allocNode(document.createTextNode(readLenStr(strPtr)));
    },
    create_text_i32(val) {
      return allocNode(document.createTextNode(String(val)));
    },
    create_text_f64(val) {
      return allocNode(document.createTextNode(Number(val.toFixed(4)).toString()));
    },
    set_prop_bool(elId, kPtr, kLen, val) {
      const el = nodes[elId];
      const key = readStr(kPtr, kLen);
      if (!SAFE_BOOL_PROPS.has(key)) {
        lastPanic = { code: 6, line: 0, message: `Security policy blocked unsafe boolean property '${key}'` };
        throw new Error(lastPanic.message);
      }
      enqueue(() => { if (el) el[key] = Boolean(val); });
    },
    on_change_arg(elId, fnIdx, arg0) {
      nodes[elId].addEventListener('change', () => {
        const name = fnIdxToName.get(fnIdx) || `__fn_${fnIdx}`;
        runTransaction(name, () => exports[`__fn_${fnIdx}`](arg0), [arg0]);
      });
    },
    set_attr_str_ptr(elId, kPtr, kLen, strPtr) {
      const el = nodes[elId];
      const key = readStr(kPtr, kLen);
      const val = readLenStr(strPtr);
      assertSafeAttr(key, val);
      enqueue(() => { el?.setAttribute(key, val); });
    },
    volt_panic(code, line, a, b) {
      let message = `Runtime panic (code ${code}) at line ${line}`;
      if (code === 1) message = `Index out of bounds at line ${line}: index ${a}, length ${b}`;
      else if (code === 2) message = `Division or modulo by zero at line ${line}`;
      else if (code === 3) message = `Invariant violated at line ${line}: "${readLenStr(b)}"`;
      else if (code === 4) message = `Memory budget exceeded: ${a} bytes > ${b} bytes`;
      else if (code === 5) message = `Assertion failed at line ${line}`;
      lastPanic = { code, line, a, b, message };
    },
    can_undo() {
      return undoStack.length > 0 ? 1 : 0;
    },
    can_redo() {
      return redoStack.length > 0 ? 1 : 0;
    },
    on_history_click(elId, isRedo) {
      nodes[elId].addEventListener('click', () => {
        if (isRedo) doRedo();
        else doUndo();
      });
    },
    inject_style(ptr, len) {
      const rawCss = readStr(ptr, len);
      assertSafeCss(rawCss);
      const css = rawCss.replace(/position\s*:\s*fixed\b/gi, 'position: relative');
      const styleEl = document.createElement('style');
      if (typeof ShadowRoot !== 'undefined' && rootElement instanceof ShadowRoot) {
        styleEl.textContent = css;
      } else {
        const scopeId = `volt-${Math.random().toString(36).slice(2, 7)}`;
        rootElement.setAttribute('data-volt-scope', scopeId);
        styleEl.textContent = css.replace(/(^|\})\s*([^{}@]+)\s*\{/g, (_, pre, sel) => {
          const scoped = sel.split(',').map((s) => `[data-volt-scope="${scopeId}"] ${s.trim()}`).join(', ');
          return `${pre}\n${scoped} {`;
        });
      }
      rootElement.appendChild(styleEl);
    },
    i32_to_str(val) {
      return writeLenStr(String(val));
    },
    f64_to_str(val) {
      return writeLenStr(Number(val.toFixed(4)).toString());
    },
    bool_to_str(val) {
      return writeLenStr(val ? 'true' : 'false');
    },
    spawn_worker_0(workerFnIdx, cbFnIdx) {
      runInWorker(workerFnIdx, [], cbFnIdx);
    },
    spawn_worker_1(workerFnIdx, arg0, cbFnIdx) {
      runInWorker(workerFnIdx, [arg0], cbFnIdx);
    },
    begin_keyed_for(slotId) {
      const slot = forSlots[slotId];
      if (!slot) return;
      if (!slot.rows) slot.rows = new Map();
      slot.nextKeys = [];
      slot.seen = new Set();
    },
    enter_keyed_row(slotId, keyVal, isStr) {
      const slot = forSlots[slotId];
      if (!slot) return -1;
      const k = isStr ? `s:${readLenStr(keyVal)}` : `i:${keyVal}`;
      slot.nextKeys.push(k);
      slot.seen.add(k);
      if (slot.rows.has(k)) {
        return -1; // Reuse existing DOM row!
      }
      const rowEl = document.createElement('span');
      rowEl.style.display = 'contents';
      const rowId = allocNode(rowEl);
      slot.rows.set(k, { rowId, rowEl });
      return rowId;
    },
    end_keyed_for(slotId) {
      const slot = forSlots[slotId];
      if (!slot) return;
      for (const [k, entry] of slot.rows.entries()) {
        if (!slot.seen.has(k)) {
          releaseSubtree(entry.rowId);
          slot.rows.delete(k);
          enqueue(() => { entry.rowEl.remove(); });
        }
      }
      const ordered = slot.nextKeys.map((k) => slot.rows.get(k).rowEl);
      enqueue(() => {
        for (const el of ordered) {
          slot.el.appendChild(el);
        }
      });
    },
    load_persist_i32(kPtr, kLen, defVal) {
      if (!allowStorage) return defVal;
      const prefix = options.storagePrefix ? String(options.storagePrefix) : 'volt:';
      const key = `${prefix}${readStr(kPtr, kLen)}`;
      try {
        const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(key) : options.storage?.[key];
        return raw !== null && raw !== undefined ? parseInt(raw, 10) : defVal;
      } catch {
        return defVal;
      }
    },
    save_persist_i32(kPtr, kLen, val) {
      if (!allowStorage) return;
      const prefix = options.storagePrefix ? String(options.storagePrefix) : 'volt:';
      const key = `${prefix}${readStr(kPtr, kLen)}`;
      try {
        if (typeof localStorage !== 'undefined') localStorage.setItem(key, String(val));
        else if (options.storage) options.storage[key] = String(val);
      } catch {}
    },
    load_persist_str(kPtr, kLen, defPtr) {
      if (!allowStorage) return defPtr;
      const prefix = options.storagePrefix ? String(options.storagePrefix) : 'volt:';
      const key = `${prefix}${readStr(kPtr, kLen)}`;
      try {
        const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(key) : options.storage?.[key];
        return raw !== null && raw !== undefined ? writeLenStr(raw) : defPtr;
      } catch {
        return defPtr;
      }
    },
    save_persist_str(kPtr, kLen, strPtr) {
      if (!allowStorage) return;
      const prefix = options.storagePrefix ? String(options.storagePrefix) : 'volt:';
      const key = `${prefix}${readStr(kPtr, kLen)}`;
      const val = readLenStr(strPtr);
      try {
        if (typeof localStorage !== 'undefined') localStorage.setItem(key, val);
        else if (options.storage) options.storage[key] = val;
      } catch {}
    },
    get_persist_version(kPtr, kLen, expectedVer) {
      if (!allowStorage) return expectedVer;
      const rawKey = readStr(kPtr, kLen);
      const prefix = options.storagePrefix ? String(options.storagePrefix) : 'volt:';
      const dataKey = `${prefix}${rawKey}`;
      const verKey = `${prefix}${rawKey}:v`;
      try {
        const store = typeof localStorage !== 'undefined' ? localStorage : options.storage;
        if (!store) return expectedVer;
        const get = (k) => (typeof store.getItem === 'function' ? store.getItem(k) : store[k]);
        const set = (k, v) => {
          if (typeof store.setItem === 'function') store.setItem(k, v);
          else store[k] = v;
        };
        const hasData = get(dataKey) !== null && get(dataKey) !== undefined;
        const rawVer = get(verKey);
        const storedVer = rawVer !== null && rawVer !== undefined ? parseInt(rawVer, 10) : (hasData ? 1 : expectedVer);
        set(verKey, String(expectedVer));
        return Number.isNaN(storedVer) ? expectedVer : storedVer;
      } catch {
        return expectedVer;
      }
    },
    set_timeout(ms, fnIdx) {
      if (activeTimers >= MAX_TIMERS) {
        lastPanic = { code: 6, line: 0, message: `Security policy blocked excessive timers (max ${MAX_TIMERS})` };
        throw new Error(lastPanic.message);
      }
      activeTimers++;
      const delay = Math.max(MIN_TIMER_MS, Number(ms) || 0);
      const name = fnIdxToName.get(fnIdx) || `__fn_${fnIdx}`;
      setTimeout(() => {
        activeTimers = Math.max(0, activeTimers - 1);
        runTransaction(name, () => exports[`__fn_${fnIdx}`](), []);
      }, delay);
    },
    set_interval(ms, fnIdx) {
      if (activeTimers >= MAX_TIMERS) {
        lastPanic = { code: 6, line: 0, message: `Security policy blocked excessive timers (max ${MAX_TIMERS})` };
        throw new Error(lastPanic.message);
      }
      activeTimers++;
      const delay = Math.max(MIN_TIMER_MS, Number(ms) || 0);
      const name = fnIdxToName.get(fnIdx) || `__fn_${fnIdx}`;
      setInterval(() => runTransaction(name, () => exports[`__fn_${fnIdx}`](), []), delay);
    },
    fetch_text_cb(urlPtr, fnIdx) {
      const url = readLenStr(urlPtr);
      const name = fnIdxToName.get(fnIdx) || `__fn_${fnIdx}`;
      const makeResult = (isOk, text) => {
        const resPtr = exports.__volt_alloc(16);
        const dv = new DataView(memory.buffer);
        dv.setInt32(resPtr, isOk ? 0 : 1, true);
        dv.setInt32(resPtr + 8, writeLenStr(text), true);
        return resPtr;
      };
      if (!isNetworkAllowed(url)) {
        runTransaction(name, () => {
          exports[`__fn_${fnIdx}`](makeResult(false, `Security policy blocked network request to ${url}`));
        }, ['Err']);
        return;
      }
      fetch(url)
        .then((r) => r.ok ? r.text().then((t) => [true, t]) : Promise.resolve([false, `HTTP ${r.status}`]))
        .catch((e) => [false, e?.message || 'Network error'])
        .then(([ok, text]) => {
          runTransaction(name, () => {
            const resPtr = makeResult(ok, text);
            exports[`__fn_${fnIdx}`](resPtr);
          }, [ok ? 'Ok' : 'Err']);
        });
    },
    get_route() {
      const h = typeof location !== 'undefined' ? (location.hash.slice(1) || '/') : '/';
      return writeLenStr(h);
    },
    set_route(strPtr) {
      const path = readLenStr(strPtr);
      if (typeof location !== 'undefined') {
        location.hash = path.startsWith('#') ? path : `#${path}`;
      }
    }
  };

  const MAX_TIMERS = options.maxTimers ?? 64;
  const MAX_WORKERS = options.maxWorkers ?? 8;
  const MIN_TIMER_MS = options.minTimerMs ?? 10;
  let activeTimers = 0;
  let activeWorkers = 0;

  function runInWorker(workerFnIdx, args, cbFnIdx) {
    if (activeWorkers >= MAX_WORKERS) {
      lastPanic = { code: 6, line: 0, message: `Security policy blocked excessive workers (max ${MAX_WORKERS})` };
      throw new Error(lastPanic.message);
    }
    const cbName = fnIdxToName.get(cbFnIdx) || `__fn_${cbFnIdx}`;
    if (typeof Worker !== 'undefined' && typeof Blob !== 'undefined') {
      activeWorkers++;
      const workerCode = `
        self.onmessage = async (e) => {
          const { wasmBytes, fnIdx, args } = e.data;
          const noop = () => 0;
          const env = new Proxy({}, { get: () => noop });
          const { instance } = await WebAssembly.instantiate(wasmBytes, { env, extern: env });
          const res = instance.exports['__fn_' + fnIdx](...args);
          self.postMessage(res);
        };
      `;
      const url = URL.createObjectURL(new Blob([workerCode], { type: 'application/javascript' }));
      const w = new Worker(url);
      w.onmessage = (e) => {
        activeWorkers = Math.max(0, activeWorkers - 1);
        w.terminate();
        URL.revokeObjectURL(url);
        runTransaction(cbName, () => exports[`__fn_${cbFnIdx}`](e.data), [e.data]);
      };
      w.postMessage({ wasmBytes, fnIdx: workerFnIdx, args });
    } else {
      Promise.resolve().then(() => {
        const res = exports[`__fn_${workerFnIdx}`](...args);
        runTransaction(cbName, () => exports[`__fn_${cbFnIdx}`](res), [res]);
      });
    }
  }

  const externProxy = new Proxy(options.extern || {}, {
    get(target, prop) {
      if (prop in target) return target[prop];
      return () => 0;
    }
  });

  const { instance } = await WebAssembly.instantiate(wasmBytes, { env, extern: externProxy });
  exports = instance.exports;
  memory = exports.memory;
  historyLimit = exports.__volt_get_history_limit();

  // Map __fn_<idx> -> human-readable function name for replay logs
  for (const [key, fn] of Object.entries(exports)) {
    if (key.startsWith('__fn_')) {
      const idx = parseInt(key.slice(5), 10);
      for (const [otherKey, otherFn] of Object.entries(exports)) {
        if (!otherKey.startsWith('__') && otherFn === fn) {
          fnIdxToName.set(idx, otherKey);
          break;
        }
      }
    }
  }

  // Initial mount (also unmounts any initially-false if-slots)
  exports.__volt_init(0);
  if (typeof exports.__volt_set_cmd_mode === 'function') {
    exports.__volt_set_cmd_mode(1);
  }
  let confirmedSnap = takeSnapshot();
  let nextIntentSeq = 1;
  const clientId = options.clientId || `c-${Math.random().toString(36).slice(2, 8)}`;
  let pendingIntents = [];
  const confirmedIntentIds = new Set();
  if (typeof window !== 'undefined') {
    window.addEventListener('hashchange', () => syncAllBuffered());
  }
  for (let i = 0; i < ifSlots.length; i++) {
    const s = ifSlots[i];
    if (s && !s.visible) {
      const target = s.detached || s.wrapper;
      if (target.parentNode) {
        target.parentNode.insertBefore(s.anchor, target);
        target.parentNode.removeChild(target);
      }
    }
  }

  // Attach convenience API
  return {
    exports,
    undo: doUndo,
    redo: doRedo,
    canUndo: () => undoStack.length > 0,
    canRedo: () => redoStack.length > 0,
    getReplayLog: () => replayLog.slice(),
    runTransaction,
    dispatchShared: (fnName, ...args) => {
      const id = `${clientId}:${nextIntentSeq++}`;
      const res = runTransaction(fnName, () => exports[fnName](...args), args);
      if (res.ok) {
        const intent = { id, fn: fnName, args };
        pendingIntents.push(intent);
        if (options.onSharedIntent) options.onSharedIntent(intent);
      }
      return { ...res, id };
    },
    reconcileShared: (confirmedBatch = []) => {
      // Rollback netcode (I21): restore last confirmed snapshot, apply canonical batch, replay pending intents
      restoreSnapshot(confirmedSnap);
      for (const intent of confirmedBatch) {
        if (confirmedIntentIds.has(intent.id)) continue;
        confirmedIntentIds.add(intent.id);
        try {
          exports[intent.fn](...(intent.args || []));
        } catch {}
      }
      confirmedSnap = takeSnapshot();
      pendingIntents = pendingIntents.filter((p) => !confirmedIntentIds.has(p.id));
      for (const p of pendingIntents) {
        try {
          exports[p.fn](...(p.args || []));
        } catch {}
      }
      syncAllBuffered();
      return { pendingCount: pendingIntents.length };
    },
    preview: (fnName, ...args) => {
      const snap = takeSnapshot();
      lastPanic = null;
      buffering = true;
      domQueue = [];
      let ok = true;
      let error = null;
      try {
        exports[fnName](...args);
      } catch (e) {
        ok = false;
        error = lastPanic || { message: e?.message || String(e) };
      }
      const domOps = domQueue.length;
      domQueue = [];
      buffering = false;
      restoreSnapshot(snap);
      return { ok, error, domOps };
    },
    getStats: () => ({
      liveHeapBytes: exports.__volt_get_heap_ptr() - exports.__volt_get_from_base(),
      activeNodes: nodes.length - freeNodeIds.length,
      freeNodeIds: freeNodeIds.length,
      undoDepth: undoStack.length,
      redoDepth: redoStack.length
    })
  };
}

// Canonical `numan` aliases alongside legacy `volt` names
export {
  mountVolt as mountNuman,
  mountVoltBytes as mountNumanBytes
};
