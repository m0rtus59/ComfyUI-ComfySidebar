import asyncio
import filecmp
import os
import platform
import re
import shutil
import subprocess
import sys
import threading
from aiohttp import web
from server import PromptServer
import folder_paths

from . import image_metadata
from . import prompt_search

NODE_CLASS_MAPPINGS = {}
NODE_DISPLAY_NAME_MAPPINGS = {}
WEB_DIRECTORY = "./js"

__all__ = ["NODE_CLASS_MAPPINGS", "NODE_DISPLAY_NAME_MAPPINGS", "WEB_DIRECTORY"]


def is_path_safe(base_dir, target_path):
    """Prevents Path Traversal attacks."""
    real_base = os.path.realpath(base_dir)
    real_target = os.path.realpath(target_path)
    try:
        # commonpath reliably handles OS-specific case sensitivity and slash logic
        return os.path.commonpath([real_base, real_target]) == real_base
    except ValueError:
        # Raised if paths are on different drives on Windows
        return False


async def _read_json_body(request):
    """Returns (data, error_response). Requires an explicit application/json content type.

    A web page on another origin can send a "simple" cross-site POST (e.g. text/plain) to a local
    ComfyUI without any CORS preflight. Insisting on application/json forces a preflight, which
    ComfyUI's CORS policy rejects, so these file-changing endpoints can't be triggered that way.
    """
    if request.content_type != "application/json":
        return None, web.json_response({"error": "Content-Type must be application/json"}, status=415)
    data = await request.json()
    if not isinstance(data, dict):
        return None, web.json_response({"error": "Expected a JSON object"}, status=400)
    return data, None


def _reserve_unique_path(directory, filename):
    """Atomically creates an empty placeholder for `filename` inside `directory`.

    If the name is taken, " (1)", " (2)", ... is added, so an existing file is never overwritten.
    Returns (path, name). The caller fills the placeholder and removes it again on failure.
    """
    stem, ext = os.path.splitext(filename)
    name = filename
    suffix = 1
    while True:
        path = os.path.join(directory, name)
        try:
            fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o666)
            os.close(fd)
            return path, name
        except FileExistsError:
            name = f"{stem} ({suffix}){ext}"
            suffix += 1


def get_all_candidate_roots(subfolder="", folder_type="output"):
    """Gathers all potential ComfyUI base directories (output, model folders, extra paths)."""
    roots = []
    try:
        roots.append(folder_paths.get_output_directory())
    except Exception:
        pass

    # Include specific model categories (loras, checkpoints, etc.)
    categories = ["loras", "checkpoints", "vae", "unet", "clip", "embeddings", "upscale_models"]
    if subfolder and subfolder in folder_paths.folder_names_and_paths:
        try:
            roots.extend(folder_paths.get_folder_paths(subfolder))
        except Exception:
            pass

    for cat in categories:
        try:
            roots.extend(folder_paths.get_folder_paths(cat))
        except Exception:
            pass

    try:
        roots.append(folder_paths.get_input_directory())
        roots.append(folder_paths.get_temp_directory())
    except Exception:
        pass

    # Deduplicate while preserving existence
    unique = []
    for r in roots:
        if r and r not in unique and os.path.exists(r):
            unique.append(r)
    return unique


def resolve_existing_path(filename="", subfolder="", folder_type="output", candidate_roots=None, strict=False):
    """Finds the actual location of a file or folder across all candidate root directories.

    strict=True is for destructive operations: the file must exist at exactly
    <root>/<subfolder>/<filename> (no fallback to a same-named file in the root),
    and only the root matching `folder_type` (output/input/temp) is considered.
    """
    candidates = candidate_roots if candidate_roots is not None else get_all_candidate_roots(subfolder, folder_type)

    if strict:
        type_dirs = {
            "output": folder_paths.get_output_directory(),
            "input": folder_paths.get_input_directory(),
            "temp": folder_paths.get_temp_directory(),
        }
        wanted = type_dirs.get(folder_type)
        if wanted is None:
            return None, None
        wanted = os.path.realpath(wanted)
        if not filename:
            return None, None
        for root in candidates:
            if os.path.realpath(root) != wanted:
                continue
            p = os.path.join(root, subfolder, filename) if subfolder else os.path.join(root, filename)
            if os.path.isfile(p) and is_path_safe(root, p):
                return p, root
        return None, None

    if filename:
        for root in candidates:
            if subfolder:
                p1 = os.path.join(root, subfolder, filename)
                if os.path.isfile(p1) and is_path_safe(root, p1):
                    return p1, root
            p2 = os.path.join(root, filename)
            if os.path.isfile(p2) and is_path_safe(root, p2):
                return p2, root

    for root in candidates:
        if subfolder:
            d1 = os.path.join(root, subfolder)
            if os.path.isdir(d1) and is_path_safe(root, d1):
                return d1, root
        if os.path.isdir(root):
            return root, root

    return None, None


def open_file_in_os(target_path):
    """Fast, native cross-platform explorer launch."""
    system = platform.system()

    if system == "Windows":
        norm_path = os.path.normpath(target_path)
        if not os.path.exists(norm_path):
            raise FileNotFoundError(f"Path not found: {norm_path}")
        if os.path.isfile(norm_path):
            # Use raw command string so Windows Explorer correctly parses /select,"path"
            subprocess.Popen(f'explorer /select,"{norm_path}"')
        else:
            subprocess.Popen(f'explorer "{norm_path}"')

    elif system == "Darwin":  # macOS
        if not os.path.exists(target_path):
            raise FileNotFoundError(f"Path not found: {target_path}")
        if os.path.isfile(target_path):
            subprocess.Popen(["open", "-R", target_path])
        else:
            subprocess.Popen(["open", target_path])

    else:  # Linux / Unix
        folder = os.path.dirname(target_path) if os.path.isfile(target_path) else target_path
        if not os.path.exists(folder):
            raise FileNotFoundError(f"Path not found: {folder}")
        if "DISPLAY" in os.environ or "WAYLAND_DISPLAY" in os.environ:
            subprocess.Popen(["xdg-open", folder], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        else:
            raise RuntimeError("Headless Linux server detected (no desktop GUI available).")


_GALLERY_EXTS = {
    ".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif",
    ".mp4", ".webm", ".mov", ".mkv",
    ".mp3", ".wav", ".ogg", ".flac", ".m4a", ".aac",
    ".glb", ".gltf", ".obj", ".fbx", ".stl",
    ".json"
}


def _relative_subfolder(directory, output_dir):
    rel_sub = os.path.relpath(directory, output_dir).replace("\\", "/")
    return "" if rel_sub == "." else rel_sub


def _list_gallery(subfolder, search, cancel):
    """Blocking directory listing / prompt search. Runs in a worker thread.

    Returns (http_status, json_payload).
    """
    # Resolve links up front: everything below is relative to realpath'd directories, so a symlinked or
    # junctioned output folder would otherwise produce "../.." subfolders.
    output_dir = os.path.realpath(folder_paths.get_output_directory())
    target_dir = os.path.realpath(os.path.join(output_dir, subfolder)) if subfolder else output_dir

    if not is_path_safe(output_dir, target_dir):
        return 403, {"error": "Unsafe path"}

    if not os.path.exists(target_dir) or not os.path.isdir(target_dir):
        return 200, {"subfolder": subfolder, "folders": [], "files": []}

    folders = []
    files = []

    if search:
        # Recursive filename + prompt-text search. Prompt metadata is only read for PNGs.
        for root, dirs, fnames in os.walk(target_dir):
            dirs[:] = [d for d in dirs if not d.startswith(".")]
            for fname in fnames:
                if cancel.is_set():
                    return 200, {
                        "subfolder": subfolder.replace("\\", "/"),
                        "folders": folders,
                        "files": files
                    }
                if fname.startswith("."):
                    continue
                ext = os.path.splitext(fname)[1].lower()
                if ext not in _GALLERY_EXTS:
                    continue

                fpath = os.path.join(root, fname)
                matched = search in fname.lower()
                if not matched and ext == ".png":
                    matched = search in prompt_search.get_prompt_search_text(fpath)
                if matched:
                    try:
                        stat = os.stat(fpath)
                    except (PermissionError, FileNotFoundError):
                        continue
                    files.append({
                        "filename": fname,
                        "subfolder": _relative_subfolder(root, output_dir),
                        "type": "output",
                        "mtime": stat.st_mtime,
                        "size": stat.st_size
                    })
    else:
        # Instant single-directory listing without reading files from disk
        with os.scandir(target_dir) as entries:
            for entry in entries:
                if entry.name.startswith("."):
                    continue
                try:
                    if entry.is_dir(follow_symlinks=False):
                        folders.append({
                            "name": entry.name,
                            "subfolder": os.path.relpath(entry.path, output_dir).replace("\\", "/"),
                            "mtime": entry.stat().st_mtime
                        })
                    elif entry.is_file(follow_symlinks=False):
                        if os.path.splitext(entry.name)[1].lower() in _GALLERY_EXTS:
                            stat = entry.stat()
                            files.append({
                                "filename": entry.name,
                                "subfolder": _relative_subfolder(os.path.dirname(entry.path), output_dir),
                                "type": "output",
                                "mtime": stat.st_mtime,
                                "size": stat.st_size
                            })
                except (PermissionError, FileNotFoundError):
                    continue

    folders.sort(key=lambda x: x["name"].lower())
    files.sort(key=lambda x: x["mtime"], reverse=True)

    return 200, {
        "subfolder": subfolder.replace("\\", "/"),
        "folders": folders,
        "files": files
    }


_LOCALES_DIR = os.path.join(os.path.dirname(os.path.realpath(__file__)), "locales")
_ALLOWED_LOCALE_FILES = {"main.json", "settings.json"}


def _get_extension_build_info():
    """Read the package version and the checked-out Git commit for the About panel."""
    version = "unknown"
    commit = "unknown"

    try:
        pyproject_path = os.path.join(os.path.dirname(os.path.realpath(__file__)), "pyproject.toml")
        with open(pyproject_path, "r", encoding="utf-8") as f:
            pyproject = f.read()
        project_match = re.search(r"(?ms)^\[project\]\s*(.*?)(?=^\[|\Z)", pyproject)
        if project_match:
            version_match = re.search(r'(?m)^\s*version\s*=\s*"([^"]+)"', project_match.group(1))
            if version_match:
                version = version_match.group(1)
    except (OSError, UnicodeError):
        pass

    try:
        result = subprocess.run(
            ["git", "rev-parse", "--short=7", "HEAD"],
            cwd=os.path.dirname(os.path.realpath(__file__)),
            capture_output=True,
            text=True,
            check=True,
            timeout=2
        )
        candidate = result.stdout.strip()
        if re.fullmatch(r"[0-9a-fA-F]{7,40}", candidate):
            commit = candidate[:7]
    except (OSError, subprocess.SubprocessError):
        pass

    return {"version": version, "commit": commit}


@PromptServer.instance.routes.get("/comfy-sidebar/version")
async def version_handler(request):
    return web.json_response(_get_extension_build_info())


@PromptServer.instance.routes.get("/comfy-sidebar/locales/{lang}/{filename}")
async def locale_file_handler(request):
    lang = request.match_info.get("lang", "").strip()
    filename = request.match_info.get("filename", "").strip()
    if not lang or filename not in _ALLOWED_LOCALE_FILES:
        return web.json_response({"error": "Not found"}, status=404)

    target_file = os.path.join(_LOCALES_DIR, lang, filename)
    if not is_path_safe(_LOCALES_DIR, target_file) or not os.path.isfile(target_file):
        return web.json_response({"error": "Not found"}, status=404)

    return web.FileResponse(target_file)



def _find_similar_prompts(subfolder, threshold, cancel, search=""):
    output_dir = os.path.realpath(folder_paths.get_output_directory())
    target_dir = os.path.realpath(os.path.join(output_dir, subfolder)) if subfolder else output_dir
    if not is_path_safe(output_dir, target_dir):
        return 403, {"error": "Unsafe path"}
    if not os.path.isdir(target_dir):
        return 200, {"groups": []}

    documents = []
    for root, dirs, fnames in os.walk(target_dir):
        dirs[:] = [d for d in dirs if not d.startswith(".")]
        for filename in fnames:
            if cancel.is_set():
                return 200, {"groups": []}
            if filename.startswith(".") or os.path.splitext(filename)[1].lower() != ".png":
                continue
            path = os.path.join(root, filename)
            # Same match as the gallery search: filename or prompt text. Only matching images are grouped.
            if search and search not in filename.lower() and search not in prompt_search.get_prompt_search_text(path):
                continue
            segments = prompt_search.get_prompt_segments(path)
            if not segments:
                continue
            try:
                stat = os.stat(path)
            except (PermissionError, FileNotFoundError):
                continue
            documents.append({
                "id": len(documents),
                "filename": filename,
                "subfolder": _relative_subfolder(root, output_dir),
                "mtime": stat.st_mtime,
                "segments": segments,
                "width": prompt_search.get_png_dimensions(path)[0],
                "height": prompt_search.get_png_dimensions(path)[1],
                "prompt": "\n".join(segments)
            })

    groups = prompt_search.find_similar_prompt_groups(documents, threshold)
    for group in groups:
        for item in group["items"]:
            item.pop("prompt", None)
            item.pop("segments", None)
    return 200, {"groups": groups, "scanned": len(documents)}


@PromptServer.instance.routes.get("/comfy-sidebar/gallery/similar-prompts")
async def gallery_similar_prompts_handler(request):
    try:
        subfolder = request.query.get("subfolder", "").strip().strip("/\\\\")
        try:
            threshold = float(request.query.get("threshold", "0.55"))
        except (TypeError, ValueError):
            threshold = 0.55
        threshold = min(0.9, max(0.25, threshold))
        search = request.query.get("search", "").strip().lower()
        cancel = threading.Event()
        loop = asyncio.get_running_loop()
        try:
            status, payload = await loop.run_in_executor(
                None, _find_similar_prompts, subfolder, threshold, cancel, search
            )
        except asyncio.CancelledError:
            cancel.set()
            raise
        return web.json_response(payload, status=status)
    except Exception as e:
        return web.json_response({"error": str(e)}, status=500)


@PromptServer.instance.routes.get("/comfy-sidebar/gallery/list")
async def gallery_list_handler(request):
    try:
        subfolder = request.query.get("subfolder", "").strip().strip("/\\")
        search = request.query.get("search", "").strip().lower()

        # Scanning can touch thousands of files: keep it off the event loop so
        # ComfyUI's server (websocket, queue updates) stays responsive.
        cancel = threading.Event()
        loop = asyncio.get_running_loop()
        try:
            status, payload = await loop.run_in_executor(None, _list_gallery, subfolder, search, cancel)
        except asyncio.CancelledError:
            cancel.set()  # client went away / sent a newer search: stop scanning
            raise
        return web.json_response(payload, status=status)
    except Exception as e:
        return web.json_response({"error": str(e)}, status=500)


@PromptServer.instance.routes.post("/comfy-sidebar/queue/prompt-search")
async def queue_prompt_search_handler(request):
    """Extract searchable prompt text from Queue API-format prompt graphs."""
    try:
        data, error = await _read_json_body(request)
        if error:
            return error
        prompts = data.get("prompts", [])
        if not isinstance(prompts, list) or len(prompts) > 32:
            return web.json_response({"error": "Expected up to 32 prompt graphs"}, status=400)

        texts = {}
        for item in prompts:
            if not isinstance(item, dict):
                continue
            pid = item.get("pid")
            graph = item.get("prompt")
            if pid is None or not isinstance(graph, dict):
                continue
            texts[str(pid)] = prompt_search.get_prompt_search_text_from_graph(graph)

        return web.json_response({"texts": texts})
    except Exception as e:
        return web.json_response({"error": str(e)}, status=400)


@PromptServer.instance.routes.post("/comfy-sidebar/open-folder")
async def open_folder_handler(request):
    try:
        data, error = await _read_json_body(request)
        if error:
            return error
        filename = (data.get("filename") or "").strip()
        subfolder = (data.get("subfolder") or "").strip()
        folder_type = (data.get("type") or "output").strip()

        target_path, _ = resolve_existing_path(filename, subfolder, folder_type)
        if not target_path:
            target_path = folder_paths.get_output_directory()

        open_file_in_os(target_path)
        return web.json_response({"success": True, "path": target_path})
    except Exception as e:
        return web.json_response({"error": str(e)}, status=400)


# --------------------------------------------------------------------------- #
# Metadata stripping + prompt lookup
# --------------------------------------------------------------------------- #

_CLEAN_DOWNLOAD_EXTENSIONS = image_metadata.SUPPORTED_EXTENSIONS


def _read_file_bytes(path):
    with open(path, "rb") as f:
        return f.read()


def _resolve_asset_file(data):
    filename = (data.get("filename") or "").strip()
    subfolder = (data.get("subfolder") or "").strip()
    folder_type = (data.get("type") or "output").strip()
    if not filename:
        return None
    path, _ = resolve_existing_path(filename, subfolder, folder_type, strict=True)
    if not path:
        path, _ = resolve_existing_path(filename, subfolder, folder_type)
    return path if path and os.path.isfile(path) else None


@PromptServer.instance.routes.get("/comfy-sidebar/capabilities")
async def capabilities_handler(request):
    """What this install can do: stripping video/audio metadata needs ffmpeg."""
    return web.json_response({"ffmpeg": await asyncio.to_thread(image_metadata.find_ffmpeg) is not None})


@PromptServer.instance.routes.post("/comfy-sidebar/download-clean")
async def download_clean_handler(request):
    """Send a media file with all embedded metadata (prompt, workflow, EXIF, tags, ...) removed."""
    try:
        data, error = await _read_json_body(request)
        if error:
            return error
        path = _resolve_asset_file(data)
        if not path:
            return web.json_response({"error": "File not found"}, status=404)
        stem, extension = os.path.splitext(os.path.basename(path))
        if extension.lower() not in _CLEAN_DOWNLOAD_EXTENSIONS:
            return web.json_response({"error": "Unsupported file type"}, status=415)

        if extension.lower() in image_metadata.MEDIA_EXTENSIONS:
            ffmpeg = image_metadata.find_ffmpeg()
            if not ffmpeg:
                return web.json_response({"error": "ffmpeg not found"}, status=501)

            def work():
                return image_metadata.strip_media_metadata(path, extension, ffmpeg)
        else:
            def work():
                return image_metadata.strip_image_metadata(_read_file_bytes(path), extension)

        try:
            cleaned = await asyncio.to_thread(work)
        except ValueError as e:
            return web.json_response({"error": str(e)}, status=422)

        download_name = f"{stem}_clean{extension.lower()}"
        return web.Response(
            body=cleaned,
            content_type="application/octet-stream",
            headers={"X-Clean-Filename": download_name, "Cache-Control": "no-store"},
        )
    except Exception as e:
        return web.json_response({"error": str(e)}, status=400)


def _history_run_texts(filename, subfolder, folder_type):
    """What nodes produced while running the job that saved this file, from ComfyUI's history.

    Display nodes (text/markdown viewers) show text, such as an LLM's reply, that is generated
    while the job runs and so is not stored in the PNG. History is kept in memory, so this covers
    images made since the server started.
    """
    try:
        queue = PromptServer.instance.prompt_queue
        items = list(queue.get_history().items())
    except Exception:
        return {}
    outputs = prompt_search.find_history_outputs(items, filename, subfolder, folder_type)
    return prompt_search.extract_history_texts(outputs) if outputs else {}


def _read_image_prompts(path, executed, run_texts=None):
    """(nodes, pruned, samplers) for a PNG, or None when it has no `prompt` chunk."""
    with open(path, "rb") as f:
        prompt = prompt_search.read_png_prompt(f)
    if prompt is None:
        return None
    return prompt_search.extract_effective_prompts(prompt, os.path.basename(path), executed, run_texts)


@PromptServer.instance.routes.post("/comfy-sidebar/image-prompt")
async def image_prompt_handler(request):
    """Return the prompt text that fed the sampler(s) which produced a PNG.

    Optional `executed`: node ids that actually ran for this image (from the live run),
    used to leave out branches the workflow contains but never executed.
    """
    try:
        data, error = await _read_json_body(request)
        if error:
            return error
        path = _resolve_asset_file(data)
        if not path:
            return web.json_response({"error": "File not found"}, status=404)
        if not path.lower().endswith(".png"):
            return web.json_response({"nodes": [], "found": False, "pruned": False, "samplers": 0})

        executed = data.get("executed")
        if not isinstance(executed, list):
            executed = None
        elif len(executed) > 20000:
            executed = executed[:20000]

        run_texts = _history_run_texts(
            os.path.basename(path), (data.get("subfolder") or "").strip(), (data.get("type") or "output").strip()
        )
        try:
            result = await asyncio.to_thread(_read_image_prompts, path, executed, run_texts)
        except Exception:
            result = None  # corrupt / non-ComfyUI PNG: same "no prompt" outcome as search
        if result is None:
            return web.json_response({"nodes": [], "found": False, "pruned": False, "samplers": 0})
        nodes, pruned, samplers = result
        return web.json_response({"nodes": nodes, "found": True, "pruned": pruned, "samplers": samplers})
    except Exception as e:
        return web.json_response({"error": str(e)}, status=400)


@PromptServer.instance.routes.post("/comfy-sidebar/delete-file")
async def delete_file_handler(request):
    try:
        data, error = await _read_json_body(request)
        if error:
            return error
        filename = (data.get("filename") or "").strip()
        subfolder = (data.get("subfolder") or "").strip()
        folder_type = (data.get("type") or "output").strip()

        if not filename:
            return web.json_response({"error": "No filename provided"}, status=400)

        # Strictly restrict deletion to generated output and temp files (protects models/checkpoints)
        delete_roots = [
            folder_paths.get_output_directory(),
            folder_paths.get_temp_directory()
        ]
        delete_roots = [os.path.realpath(r) for r in delete_roots if r and os.path.exists(r)]

        target_file, root = resolve_existing_path(filename, subfolder, folder_type, candidate_roots=delete_roots, strict=True)

        # Normalize nested paths before calling Windows Shell APIs used by send2trash.
        # Mixed separators are accepted by Python's path helpers but can trigger
        # ERROR_INVALID_PARAMETER in the Recycle Bin operation on Windows.
        if target_file:
            target_file = os.path.realpath(os.path.abspath(os.path.normpath(target_file)))
            root = os.path.realpath(root) if root else root

        if not target_file or not os.path.isfile(target_file) or not is_path_safe(root, target_file):
            return web.json_response({"error": "File not found or outside output directory"}, status=404)

        # Never fall back to a permanent delete on our own for output files: the user asked for the Recycle Bin.
        # When the trash can't be used we report it (409) so the UI can offer to turn on
        # direct deletion or help fix send2trash, instead of silently destroying the file.
        # Files in ComfyUI's temp folder are always deleted permanently: ComfyUI wipes that folder itself
        # on every start and exit, so a Recycle Bin copy would only litter the bin (and a missing send2trash
        # could never block deleting something that is disposable anyway).
        in_temp = False
        try:
            temp_root = os.path.realpath(folder_paths.get_temp_directory())
            in_temp = bool(root) and os.path.realpath(root) == temp_root
        except Exception:
            pass
        permanent = data.get("permanent") is True or in_temp
        if permanent:
            os.remove(target_file)
            action = "deleted"
        else:
            try:
                import send2trash
            except ImportError:
                return web.json_response({
                    "error": "The send2trash package is not installed.",
                    "code": "trash_unavailable",
                    "python": sys.executable
                }, status=409)
            try:
                send2trash.send2trash(target_file)
                action = "trashed"
            except Exception as e:
                return web.json_response({
                    "error": str(e) or e.__class__.__name__,
                    "code": "trash_failed",
                    "python": sys.executable
                }, status=409)

        return web.json_response({"success": True, "deleted": target_file, "action": action})
    except Exception as e:
        return web.json_response({"error": str(e)}, status=500)


@PromptServer.instance.routes.post("/comfy-sidebar/move-temp-to-output")
async def move_temp_to_output_handler(request):
    try:
        data, error = await _read_json_body(request)
        if error:
            return error
        filename = (data.get("filename") or "").strip()
        subfolder = (data.get("subfolder") or "").strip()
        folder_type = (data.get("type") or "").strip()

        if not filename or folder_type != "temp":
            return web.json_response({"error": "Only files from the temp directory can be moved"}, status=400)

        if os.path.basename(filename) != filename or filename in (".", ".."):
            return web.json_response({"error": "Invalid filename"}, status=400)

        if os.path.splitext(filename)[1].lower() not in {
            ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tif", ".tiff", ".avif"
        }:
            return web.json_response({"error": "Only image files can be moved"}, status=400)

        temp_dir = folder_paths.get_temp_directory()
        output_dir = folder_paths.get_output_directory()
        source_path, source_root = resolve_existing_path(
            filename, subfolder, "temp",
            candidate_roots=[os.path.realpath(temp_dir)], strict=True
        )

        if not source_path or not os.path.isfile(source_path) or not is_path_safe(source_root, source_path):
            return web.json_response({"error": "Temp image not found"}, status=404)

        os.makedirs(output_dir, exist_ok=True)

        # Reserve a unique destination without ever overwriting an existing output.
        destination_path, destination_name = _reserve_unique_path(output_dir, filename)

        try:
            shutil.copy2(source_path, destination_path)
        except Exception:
            try:
                os.remove(destination_path)
            except OSError:
                pass
            raise

        # The copy is what matters. On Windows the source can still be locked (for example by a browser
        # tab that is displaying it); a leftover temp file is harmless because ComfyUI clears temp on start.
        try:
            os.remove(source_path)
        except OSError:
            pass

        return web.json_response({
            "success": True,
            "filename": destination_name,
            "subfolder": "",
            "type": "output"
        })
    except Exception as e:
        return web.json_response({"error": str(e)}, status=500)


@PromptServer.instance.routes.post("/comfy-sidebar/promote-output")
async def promote_output_handler(request):
    try:
        data, error = await _read_json_body(request)
        if error:
            return error
        raw_filename = (data.get("filename") or "").strip()
        filename = os.path.basename(raw_filename)
        subfolder = (data.get("subfolder") or "").strip()
        folder_type = (data.get("type") or "output").strip()

        # Strict lookup: exactly <root for `type`>/<subfolder>/<filename>. The lenient search used before
        # could pick a same-named file from another folder (or another subfolder) and copy the wrong image.
        target_file, root = resolve_existing_path(raw_filename, subfolder, folder_type, strict=True)
        if not target_file or not os.path.isfile(target_file):
            return web.json_response({"error": "File not found"}, status=404)

        input_dir = folder_paths.get_input_directory()
        os.makedirs(input_dir, exist_ok=True)
        dest_path = os.path.join(input_dir, filename)
        if not is_path_safe(input_dir, dest_path):
            return web.json_response({"error": "Unsafe destination path"}, status=403)

        # Promoting the same image twice reuses the existing input file. A *different* image that
        # merely shares the name (output counters restart per prefix) must never overwrite it.
        if os.path.isfile(dest_path) and filecmp.cmp(target_file, dest_path, shallow=False):
            return web.json_response({"name": filename})

        dest_path, dest_name = _reserve_unique_path(input_dir, filename)
        try:
            shutil.copy2(target_file, dest_path)
        except Exception:
            try:
                os.remove(dest_path)
            except OSError:
                pass
            raise
        return web.json_response({"name": dest_name})
    except Exception as e:
        return web.json_response({"error": str(e)}, status=500)

@PromptServer.instance.routes.post("/comfy-sidebar/files-exist")
async def files_exist_handler(request):
    """Reports which of the given output/input/temp files are still on disk.

    Body: {"files": [{"filename": ..., "subfolder": ..., "type": "output|input|temp"}, ...]}
    Answer: {"exists": [true, false, ...]} in the same order.

    The Queue uses this to tell "the file is really gone" (temp folder cleared, file deleted) from a
    one-off failed image request, so a card is never dropped just because a request failed.
    Anything that can't be judged (unknown type, malformed entry) is reported as existing.
    """
    try:
        data, error = await _read_json_body(request)
        if error:
            return error
        files = data.get("files")
        if not isinstance(files, list) or len(files) > 2000:
            return web.json_response({"error": "Expected a list of at most 2000 files"}, status=400)

        exists = []
        for item in files:
            if not isinstance(item, dict):
                exists.append(True)
                continue
            filename = (item.get("filename") or "").strip()
            subfolder = (item.get("subfolder") or "").strip()
            folder_type = (item.get("type") or "output").strip()
            if not filename or folder_type not in ("output", "input", "temp"):
                exists.append(True)
                continue
            path, _ = resolve_existing_path(filename, subfolder, folder_type, strict=True)
            exists.append(bool(path and os.path.isfile(path)))
        return web.json_response({"exists": exists})
    except Exception as e:
        return web.json_response({"error": str(e)}, status=500)
