"""Extract searchable prompt text from ComfyUI prompt graphs and PNG outputs.

This module has no ComfyUI imports, so it can be used and tested on its own.

How it works
------------
* Only the PNG ``prompt`` text chunk is read. Other chunks (notably the often
  multi-megabyte ``workflow`` chunk) are skipped with a seek, never parsed.
* From API-format prompt graphs (whether supplied by Queue or read from PNGs),
  collect only the strings that actually
  feed a text-encoder node (``CLIPTextEncode`` and friends), following links to
  upstream string/primitive/concat nodes. Model names, sampler names, file
  names and other string widgets are ignored.
* Extracted text is cached per file (keyed by mtime + size), so repeated
  searches only pay for files that are new or changed.
"""

import json
import os
import re
import struct
import sys
import threading
import zlib
from collections import OrderedDict

_PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"

# Input names that can carry prompt text (substring match, lower-case).
# Deliberately does not match plain "clip", "model", "vae", "image", etc.
_PROMPT_KEY_HINTS = (
    "text", "prompt", "positive", "negative", "caption",
    "string", "value", "t5xxl", "clip_l", "clip_g",
)
_MAX_LINK_DEPTH = 6
_MAX_PROMPT_CHUNK_BYTES = 16 * 1024 * 1024
_MAX_TEXT_CHARS_PER_FILE = 50_000

_CACHE_MAX_ENTRIES = 20_000
_cache = OrderedDict()  # path -> ((mtime_ns, size), lowercased prompt text, segments, (width, height))
_cache_lock = threading.Lock()


# --------------------------------------------------------------------------- #
# Prompt graph -> text
# --------------------------------------------------------------------------- #

def _is_prompt_key(name):
    lowered = str(name).lower()
    return any(hint in lowered for hint in _PROMPT_KEY_HINTS)


def _is_encoder(class_type):
    lowered = str(class_type or "").lower()
    return "textencode" in lowered or "prompt" in lowered


def _is_link(value):
    # API-format link: [source_node_id, output_slot]
    return isinstance(value, list) and len(value) == 2 and isinstance(value[1], int)


def extract_prompt_texts(prompt):
    """Return the prompt strings found in an API-format ComfyUI prompt dict."""
    if not isinstance(prompt, dict):
        return []

    texts = []
    seen = set()

    def visit(node_id, depth):
        key = str(node_id)
        if key in seen or depth > _MAX_LINK_DEPTH:
            return
        seen.add(key)
        node = prompt.get(key)
        inputs = node.get("inputs") if isinstance(node, dict) else None
        if not isinstance(inputs, dict):
            return
        for name, value in inputs.items():
            if not _is_prompt_key(name):
                continue
            if isinstance(value, str):
                if value.strip():
                    texts.append(value)
            elif _is_link(value):
                visit(value[0], depth + 1)

    starts = [
        node_id for node_id, node in prompt.items()
        if isinstance(node, dict) and _is_encoder(node.get("class_type"))
    ]
    if not starts:
        # Unusual graph with no recognisable text-encoder node: fall back to
        # every node, still restricted to prompt-like input names.
        starts = list(prompt)
    for node_id in starts:
        visit(node_id, 0)
    return texts


# --------------------------------------------------------------------------- #
# Effective prompt: what actually fed the sampler(s) that produced an image
# --------------------------------------------------------------------------- #

# Input names that carry conditioning between nodes (followed when tracing a sampler).
_COND_KEY_HINTS = ("positive", "negative", "conditioning", "condition")
_MAX_TRACE_DEPTH = 12
_MODEL_FILE_SUFFIXES = (".safetensors", ".ckpt", ".pt", ".pth", ".bin", ".gguf", ".sft", ".onnx")


def _is_trace_key(name):
    lowered = str(name).lower()
    return _is_prompt_key(name) or any(hint in lowered for hint in _COND_KEY_HINTS)


def _is_text_value(value):
    if not isinstance(value, str) or not value.strip():
        return False
    # A text-ish input name can hold a model file name (for example "text_encoder").
    return not value.strip().lower().endswith(_MODEL_FILE_SUFFIXES)


def _node_inputs(prompt, node_id):
    node = prompt.get(str(node_id))
    inputs = node.get("inputs") if isinstance(node, dict) else None
    return inputs if isinstance(inputs, dict) else {}


def _is_output_node(node):
    if not isinstance(node, dict):
        return False
    inputs = node.get("inputs")
    if isinstance(inputs, dict) and "filename_prefix" in inputs:
        return True
    class_type = str(node.get("class_type") or "").lower()
    return "save" in class_type or "preview" in class_type


def _prefix_base(prefix):
    # "%date:yyyy-MM-dd%/MyRun_%seed%" -> "myrun_": subfolders and %tokens% are not part of the name.
    base = str(prefix).replace("\\", "/").split("/")[-1]
    return re.sub(r"%[^%]*%", "", base).strip().lower()


def _find_output_nodes(prompt, filename):
    """Output nodes that wrote `filename`; every output node if none can be matched."""
    outputs = [nid for nid, node in prompt.items() if _is_output_node(node)]
    if not filename or len(outputs) < 2:
        return outputs
    stem = os.path.splitext(os.path.basename(str(filename)))[0].lower()
    matched = []
    for nid in outputs:
        prefix = _node_inputs(prompt, nid).get("filename_prefix")
        base = _prefix_base(prefix) if isinstance(prefix, str) else ""
        if base and stem.startswith(base):
            matched.append(nid)
    return matched or outputs


def _ancestor_depths(prompt, starts, allowed):
    """{node_id: distance from the nearest start} over every link, upstream."""
    depth = {}
    queue = []
    for node_id in starts:
        if node_id not in depth and (allowed is None or node_id in allowed):
            depth[node_id] = 0
            queue.append(node_id)
    index = 0
    while index < len(queue):
        current = queue[index]
        index += 1
        for value in _node_inputs(prompt, current).values():
            if not _is_link(value):
                continue
            source = str(value[0])
            if source in depth or source not in prompt:
                continue
            if allowed is not None and source not in allowed:
                continue
            depth[source] = depth[current] + 1
            queue.append(source)
    return depth


def _trace_texts(prompt, value, allowed, role):
    """[(node_id, input_name, text)] that feed one conditioning input, following links upstream.

    `role` ("positive" / "negative") keeps the two apart through pass-through conditioning
    nodes such as ControlNet apply, which take both and hand both on.
    """
    found = []
    seen = set()
    opposite = "negative" if role == "positive" else "positive"

    def visit(node_id, level):
        key = str(node_id)
        if key in seen or level > _MAX_TRACE_DEPTH:
            return
        if allowed is not None and key not in allowed:
            return
        seen.add(key)
        inputs = _node_inputs(prompt, key)
        passes_both = "positive" in inputs and "negative" in inputs
        for name, item in inputs.items():
            if passes_both and str(name).lower() == opposite:
                continue
            if not _is_trace_key(name):
                continue
            if _is_text_value(item):
                found.append((key, str(name), item))
            elif _is_link(item):
                visit(item[0], level + 1)

    if _is_link(value):
        visit(value[0], 0)
    return found


def _find_heads(prompt, depths):
    """Samplers (guidance consumers) in the upstream graph, nearest to the output first."""
    # Nodes with a `positive` input: KSampler and friends, but also conditioning modifiers such as
    # ControlNet apply, which are folded into the sampler that consumes them.
    consumers = {nid for nid in depths if "positive" in _node_inputs(prompt, nid)}
    absorbed = set()
    for nid in consumers:
        for name, value in _node_inputs(prompt, nid).items():
            if _is_link(value) and any(hint in str(name).lower() for hint in _COND_KEY_HINTS):
                source = str(value[0])
                if source in consumers and source != nid:
                    absorbed.add(source)
    return sorted(
        consumers - absorbed,
        key=lambda nid: (depths[nid], int(nid) if str(nid).isdigit() else 0, str(nid)),
    )


# Settings-like inputs that are long enough to look like prose but are not prompt text.
_NOT_PROMPT_KEYS = ("filename_prefix", "filename", "path", "url", "folder", "directory")
_MAX_LOOSE_TEXTS = 12
_MAX_LOOSE_CHARS = 4000
_MAX_RUN_TEXT_CHARS = 20000


def _is_loose_text(name, value):
    """A sentence-like string that is not a setting (a prompt, instruction or template)."""
    if not _is_text_value(value) or str(name).lower() in _NOT_PROMPT_KEYS:
        return False
    text = value.strip()
    return len(text) >= 12 and bool(re.search(r"[\s,]", text))


def _workflow_levels(prompt, node_ids):
    """{node_id: 0 for sources, else 1 + the deepest upstream node}: reading order of the pipeline."""
    levels = {}

    def level_of(node_id, trail):
        if node_id in levels:
            return levels[node_id]
        if node_id in trail:  # a cycle cannot occur in a valid prompt; never loop on a broken one
            return 0
        trail.add(node_id)
        deepest = -1
        for value in _node_inputs(prompt, node_id).values():
            if _is_link(value) and str(value[0]) in node_ids:
                deepest = max(deepest, level_of(str(value[0]), trail))
        trail.discard(node_id)
        levels[node_id] = deepest + 1
        return levels[node_id]

    for node_id in node_ids:
        level_of(node_id, set())
    return levels


def _collect_prompt_nodes(prompt, filename, allowed, max_loose=_MAX_LOOSE_TEXTS, run_texts=None):
    """Text-carrying nodes upstream of the output, in workflow order, and the sampler count.

    Texts come from two places: the sampler's positive/negative inputs followed upstream
    (exact), and any other sentence-like string in the upstream graph, whatever its input is
    called (LLM helpers, wildcard or concat nodes with unusual names), so prompt text can't hide.
    """
    outputs = _find_output_nodes(prompt, filename)
    depths = _ancestor_depths(prompt, outputs, allowed)
    heads = _find_heads(prompt, depths)

    collected = {}  # node_id -> {input_name: text}
    used = set()

    def add(node_id, name, text):
        node_texts = collected.setdefault(str(node_id), {})
        if name in node_texts:
            return
        node_texts[name] = text.strip()
        used.add(text.strip())

    samplers = 0
    for head in heads:
        inputs = _node_inputs(prompt, head)
        before = len(used)
        for role in ("positive", "negative"):
            if _is_text_value(inputs.get(role)):
                add(head, role, inputs[role])
            for node_id, name, text in _trace_texts(prompt, inputs.get(role), allowed, role):
                add(node_id, name, text)
        if len(used) > before:
            samplers += 1

    loose = 0
    for node_id in sorted(depths, key=lambda n: (depths[n], int(n) if str(n).isdigit() else 0, str(n))):
        for name, value in _node_inputs(prompt, node_id).items():
            if loose >= max_loose:
                break
            if _is_loose_text(name, value) and value.strip() not in used:
                add(node_id, str(name), value[:_MAX_LOOSE_CHARS])
                loose += 1

    # Text a node produced while running (an LLM's reply shown by a display node, for example). It
    # exists only in the run's recorded outputs, never in the PNG, and display nodes sit beside the
    # image's own path rather than on it, so they are taken from the whole graph.
    for node_id, texts in (run_texts or {}).items():
        node_id = str(node_id)
        if node_id not in prompt or (allowed is not None and node_id not in allowed):
            continue
        for index, text in enumerate(texts):
            if _is_text_value(text) and text.strip() not in used:
                add(node_id, "output" if index == 0 else "output %d" % (index + 1), text[:_MAX_RUN_TEXT_CHARS])

    # Levels over the whole graph, so a display node ends up after the node whose text it shows.
    levels = _workflow_levels(prompt, set(prompt))
    nodes = []
    for node_id in sorted(collected, key=lambda n: (levels.get(n, 0), int(n) if n.isdigit() else 0, n)):
        node = prompt.get(node_id) or {}
        meta = node.get("_meta") if isinstance(node.get("_meta"), dict) else {}
        nodes.append({
            "node": node_id,
            "title": str(meta.get("title") or node.get("class_type") or ""),
            "texts": [{"name": name, "text": text} for name, text in collected[node_id].items()],
        })
    return nodes, samplers


def extract_effective_prompts(prompt, filename=None, executed=None, run_texts=None):
    """Prompt text that led to `filename`: one entry per text-carrying node, first inputs first.

    Unlike extract_prompt_texts (built for search: every text-encoder string in the graph),
    this starts at the output node that saved the image and looks only upstream of it, so
    unrelated branches are left out. Nodes are ordered like the pipeline reads, sources first
    (the typed prompt before the LLM that rewrites it before the encoder), because the first
    inputs are the ones that define the result.

    `executed` is an optional list of node ids that really ran (or were served from cache)
    for this image. A workflow can contain branches that were never executed, such as a
    skipped refine pass; with the run record those are excluded exactly. Without it every
    sampler path in the graph is included.

    `run_texts` is an optional {node_id: [text]} of what nodes produced while running (see
    extract_history_texts): the processed text an LLM node returned, which the PNG does not hold.

    Returns (nodes, pruned, samplers): nodes is a list of
    {"node", "title", "texts": [{"name": input name, "text"}]}.
    """
    if not isinstance(prompt, dict):
        return [], False, 0

    allowed = {str(node_id) for node_id in executed} if executed else None
    nodes, samplers = _collect_prompt_nodes(prompt, filename, allowed, run_texts=run_texts)
    pruned = allowed is not None
    if not nodes and pruned:
        # The run record doesn't match this graph (e.g. ids from a different run): ignore it.
        nodes, samplers = _collect_prompt_nodes(prompt, filename, None, run_texts=run_texts)
        pruned = False

    if not nodes:
        # Nothing recognisable upstream of an output: the strings prompt search uses.
        seen = set()
        texts = []
        for text in extract_prompt_texts(prompt):
            text = text.strip()
            if text and text not in seen:
                seen.add(text)
                texts.append({"name": "", "text": text})
        if texts:
            nodes = [{"node": None, "title": "", "texts": texts}]
    return nodes, pruned, samplers


# Strings in a node's recorded outputs that are file references, not text.
_FILE_REFERENCE = re.compile(
    r"\.(png|jpe?g|webp|gif|bmp|tiff?|mp4|webm|mov|mkv|avi|flac|mp3|ogg|wav|m4a|glb|gltf|obj|ply|safetensors|ckpt|pt|pth|bin)$",
    re.IGNORECASE,
)


def extract_history_texts(outputs):
    """{node_id: [text]} from the `outputs` of a finished run in ComfyUI's history.

    Display nodes (text/markdown viewers, LLM helpers) report what they show here, as lists of
    strings. File references such as saved image names are not text and are skipped.
    """
    found = {}
    if not isinstance(outputs, dict):
        return found
    for node_id, output in outputs.items():
        if not isinstance(output, dict):
            continue
        texts = []
        for value in output.values():
            for item in value if isinstance(value, list) else [value]:
                if isinstance(item, dict):
                    item = item.get("text")
                if isinstance(item, str) and item.strip() and not _FILE_REFERENCE.search(item.strip()):
                    texts.append(item)
        if texts:
            found[str(node_id)] = texts
    return found


def find_history_outputs(history_items, filename, subfolder="", folder_type="output"):
    """`outputs` of the newest run in `history_items` ([(prompt_id, entry)]) that saved this file."""
    subfolder = subfolder or ""
    for _prompt_id, entry in reversed(list(history_items)):
        outputs = entry.get("outputs") if isinstance(entry, dict) else None
        if not isinstance(outputs, dict):
            continue
        for output in outputs.values():
            if not isinstance(output, dict):
                continue
            for value in output.values():
                if not isinstance(value, list):
                    continue
                for item in value:
                    if (isinstance(item, dict) and item.get("filename") == filename
                            and (item.get("subfolder") or "") == subfolder
                            and (item.get("type") or "output") == (folder_type or "output")):
                        return outputs
    return None


def extract_search_texts(prompt):
    """Every prompt string worth searching: a superset of what the prompt view shows.

    Text-encoder strings (extract_prompt_texts) plus the text of any other node upstream of an
    output: LLM helpers, wildcard or concat nodes whose inputs are not named like prompts. Without
    these, a word visible in the prompt view could not be found by the Gallery search or grouped
    by the similar-prompts finder. Settings such as sampler or model names are not included.
    """
    texts = list(extract_prompt_texts(prompt))
    seen = {text.strip() for text in texts}
    nodes, _ = _collect_prompt_nodes(prompt, None, None, max_loose=200)
    for node in nodes:
        for entry in node["texts"]:
            if entry["text"] not in seen:
                seen.add(entry["text"])
                texts.append(entry["text"])
    return texts


def get_prompt_segments_from_graph(prompt):
    """Return the individual lower-cased prompt strings (one per text input).

    Kept separate (not joined) so callers can tell apart text that is shared
    verbatim by many images, such as an LLM enhancer's meta-prompt, from the
    text that is unique to one image. Strings are interned so identical
    boilerplate is stored once across the whole cache.
    """
    segments = []
    budget = _MAX_TEXT_CHARS_PER_FILE
    for text in extract_search_texts(prompt):
        if budget <= 0:
            break
        text = text.lower()[:budget]
        budget -= len(text)
        segments.append(sys.intern(text))
    return tuple(segments)


def get_prompt_search_text_from_graph(prompt):
    """Return lower-cased prompt text (see extract_search_texts) from an API-format graph."""
    return "\n".join(extract_search_texts(prompt)).lower()[:_MAX_TEXT_CHARS_PER_FILE]


# --------------------------------------------------------------------------- #
# PNG chunk reading
# --------------------------------------------------------------------------- #

def _inflate(data, limit=_MAX_PROMPT_CHUNK_BYTES):
    # Bounded decompress: refuses to expand beyond `limit` bytes.
    return zlib.decompressobj().decompress(data, limit)


def _decode_text_chunk(chunk_type, data, nul):
    """Decode tEXt / zTXt / iTXt chunk data (keyword already located at `nul`)."""
    if chunk_type == b"tEXt":
        return data[nul + 1:].decode("latin-1")

    if chunk_type == b"zTXt":
        if data[nul + 1] != 0:  # only compression method 0 (zlib) exists
            return None
        return _inflate(data[nul + 2:]).decode("latin-1")

    # iTXt: keyword\0 compression_flag compression_method language\0 translated\0 text
    flag = data[nul + 1]
    rest = data[nul + 3:]
    lang_end = rest.index(b"\x00")
    translated_end = rest.index(b"\x00", lang_end + 1)
    body = rest[translated_end + 1:]
    if flag == 1:
        body = _inflate(body)
    return body.decode("utf-8", errors="replace")


def read_png_size(fileobj):
    """Return (width, height) from the IHDR chunk of an open PNG, or (0, 0)."""
    try:
        fileobj.seek(0)
        head = fileobj.read(24)
        if len(head) == 24 and head[:8] == _PNG_SIGNATURE and head[12:16] == b"IHDR":
            return struct.unpack(">II", head[16:24])
    except Exception:
        pass
    return (0, 0)


def read_png_prompt(fileobj):
    """Return the parsed ``prompt`` JSON from an open PNG file, or None."""
    if fileobj.read(8) != _PNG_SIGNATURE:
        return None
    while True:
        header = fileobj.read(8)
        if len(header) < 8:
            return None
        length = int.from_bytes(header[:4], "big")
        chunk_type = header[4:]
        if chunk_type in (b"IDAT", b"IEND"):
            return None  # ComfyUI writes its text chunks before the image data

        if chunk_type in (b"tEXt", b"zTXt", b"iTXt"):
            head = fileobj.read(min(length, 80))  # keyword is at most 79 bytes
            nul = head.find(b"\x00")
            if nul != -1 and head[:nul] == b"prompt":
                if length > _MAX_PROMPT_CHUNK_BYTES:
                    return None
                data = head + fileobj.read(length - len(head))
                text = _decode_text_chunk(chunk_type, data, nul)
                return json.loads(text) if text else None
            fileobj.seek(length - len(head) + 4, 1)  # rest of data + CRC
        else:
            fileobj.seek(length + 4, 1)


# --------------------------------------------------------------------------- #
# Cached per-file text
# --------------------------------------------------------------------------- #

def _load_entry(path):
    """Return (text, segments, (width, height)) for a PNG, cached by mtime + size."""
    try:
        st = os.stat(path)
    except OSError:
        return "", (), (0, 0)
    signature = (st.st_mtime_ns, st.st_size)

    with _cache_lock:
        hit = _cache.get(path)
        if hit and hit[0] == signature:
            _cache.move_to_end(path)
            return hit[1], hit[2], hit[3]

    text, segments, dims = "", (), (0, 0)
    try:
        with open(path, "rb") as f:
            dims = read_png_size(f)
            f.seek(0)
            prompt = read_png_prompt(f)
        if prompt is not None:
            text = get_prompt_search_text_from_graph(prompt)
            segments = get_prompt_segments_from_graph(prompt)
    except Exception:
        # Corrupt / truncated / non-ComfyUI PNG: treat as "no prompt".
        text, segments = "", ()

    with _cache_lock:
        _cache[path] = (signature, text, segments, dims)
        _cache.move_to_end(path)
        while len(_cache) > _CACHE_MAX_ENTRIES:
            _cache.popitem(last=False)
    return text, segments, dims


def get_prompt_search_text(path):
    """Lower-cased prompt text of a PNG ('' if none). Cached by mtime + size."""
    return _load_entry(path)[0]


def get_png_dimensions(path):
    """(width, height) of a PNG as read from its header, (0, 0) if unknown."""
    return _load_entry(path)[2]


def get_prompt_segments(path):
    """Lower-cased prompt strings of a PNG, one per text input (() if none)."""
    return _load_entry(path)[1]


def clear_cache():
    with _cache_lock:
        _cache.clear()


# --------------------------------------------------------------------------- #
# Similar-prompt grouping
# --------------------------------------------------------------------------- #

_BOILERPLATE_MIN_DOCS = 3
_BOILERPLATE_DISTINCT_RATIO = 0.5


def _strip_shared_boilerplate(documents):
    """Drop text that many *different* images share verbatim.

    Typical case: an LLM prompt-enhancer node whose long meta-prompt is stored
    in every image made with it. Counting such a string as evidence would put
    all of those images in one 100% group.

    A string is boilerplate when at least a few images contain it and those
    images are otherwise different from each other. If they are also identical
    in all their other text (a plain seed sweep of one prompt), the string is
    real content and is kept, so true duplicates are still found.

    Documents may carry a "segments" list (one entry per text input); documents
    without it are left untouched. Returns new dicts with "prompt" rebuilt.
    """
    seg_sets = []
    holders = {}
    for index, item in enumerate(documents):
        segments = item.get("segments")
        normalized = None
        if segments:
            normalized = frozenset(
                " ".join(str(seg).split()) for seg in segments if str(seg).strip()
            )
        seg_sets.append(normalized)
        for seg in normalized or ():
            holders.setdefault(seg, []).append(index)

    boilerplate = set()
    for seg, indices in holders.items():
        if len(indices) < _BOILERPLATE_MIN_DOCS:
            continue
        rests = {seg_sets[i] - {seg} for i in indices}
        if len(rests) / len(indices) >= _BOILERPLATE_DISTINCT_RATIO:
            boilerplate.add(seg)

    if not boilerplate:
        return documents

    cleaned = []
    for item, segs in zip(documents, seg_sets):
        if segs is None:
            cleaned.append(item)
            continue
        kept = sorted(seg for seg in segs if seg not in boilerplate)
        cleaned.append({**item, "prompt": "\n".join(kept)})
    return cleaned


def find_similar_prompt_groups(documents, threshold=0.55):
    """Group prompt documents by token-set Jaccard similarity.

    Documents are dictionaries containing an id and prompt text. Candidate
    pairs are generated through an inverted index, avoiding a full all-pairs
    comparison for unrelated prompts.
    """
    documents = _strip_shared_boilerplate(documents)

    docs = []
    for item in documents:
        text = str(item.get("prompt") or "").lower()
        tokens = {
            token for token in re.findall(r"[a-z0-9_]+", text)
            if len(token) > 2
        }
        if tokens:
            docs.append({**item, "_tokens": tokens})

    if len(docs) < 2:
        return []

    # Remove very common tokens: they add little evidence of a duplicate.
    frequencies = {}
    for doc in docs:
        for token in doc["_tokens"]:
            frequencies[token] = frequencies.get(token, 0) + 1
    common_limit = max(3, int(len(docs) * 0.8))
    for doc in docs:
        doc["_tokens"] = {
            token for token in doc["_tokens"]
            if frequencies[token] <= common_limit
        }

    inverted = {}
    for index, doc in enumerate(docs):
        for token in doc["_tokens"]:
            inverted.setdefault(token, []).append(index)

    # Count shared tokens per candidate pair straight from the inverted index.
    # Jaccard then needs no set intersection/union: |A∪B| = |A| + |B| - shared.
    overlaps = {}
    for indices in inverted.values():
        if len(indices) > 500:
            continue
        for offset, left in enumerate(indices):
            for right in indices[offset + 1:]:
                key = (left, right)
                overlaps[key] = overlaps.get(key, 0) + 1

    parent = list(range(len(docs)))
    rank = [0] * len(docs)

    def find(index):
        while parent[index] != index:
            parent[index] = parent[parent[index]]
            index = parent[index]
        return index

    def union(left, right):
        left_root, right_root = find(left), find(right)
        if left_root == right_root:
            return
        if rank[left_root] < rank[right_root]:
            left_root, right_root = right_root, left_root
        parent[right_root] = left_root
        if rank[left_root] == rank[right_root]:
            rank[left_root] += 1

    scores = {}
    sizes = [len(doc["_tokens"]) for doc in docs]
    for (left, right), shared in overlaps.items():
        size_a, size_b = sizes[left], sizes[right]
        if not size_a or not size_b:
            continue
        # Jaccard can never exceed min/max of the set sizes: cheap early exit.
        if min(size_a, size_b) / max(size_a, size_b) < threshold:
            continue
        score = shared / (size_a + size_b - shared)
        if score >= threshold:
            scores[(left, right)] = score
            union(left, right)

    groups = {}
    for index in range(len(docs)):
        root = find(index)
        groups.setdefault(root, []).append(index)

    group_scores = {}
    for (left, _right), score in scores.items():
        group_scores.setdefault(find(left), []).append(score)

    result = []
    for root, indices in groups.items():
        if len(indices) < 2:
            continue
        items = []
        for index in indices:
            item = {key: value for key, value in docs[index].items() if key != "_tokens"}
            items.append(item)
        items.sort(key=lambda item: item.get("mtime", 0), reverse=True)
        matched_scores = group_scores.get(root, [])
        average_score = sum(matched_scores) / len(matched_scores) if matched_scores else 0
        result.append({
            "similarity": round(average_score * 100),
            "items": items
        })

    result.sort(key=lambda group: (group["similarity"], len(group["items"])), reverse=True)
    return result
