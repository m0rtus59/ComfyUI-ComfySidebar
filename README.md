<p align="center">
  <img src="assets/banner.png" alt="Comfy Sidebar" width="100%">
</p>

# ComfyUI-ComfySidebar

A compact and powerful layout overhaul for ComfyUI that makes generation results easier to browse, preview, compare, and manage.

## ✨ Features

* **Compact, information-dense layout** with visual previews that let you see what is happening at a glance. Optional UI elements and sidebar tabs can be hidden when you don't need them.

  <img src="assets/layout.png" alt="ComfySidebar layout">
  
* **Left or right side:** Choose which side the sidebar appears on in ComfyUI settings.

* **Simplified mouse-friendly workflow** with drag-and-drop support and convenient actions for moving results back into the workflow, opening files, and managing outputs. Hold `Ctrl` for extra actions such as opening an image's location, downloading a copy with its metadata stripped (prompt, workflow, EXIF and tags removed, nothing re-encoded; PNG, JPEG, WebP and GIF, plus MP4, WebM, MOV, MKV, FLAC, MP3, OGG, WAV and M4A when ffmpeg is installed), deleting it directly from your device, or moving a temporary image to your Outputs folder.

  <img src="assets/controls.png" alt="ComfySidebar controls overview">

* **Built-in comparison tool** for quickly comparing two generated results side by side.

  <img src="assets/compare.png" alt="ComfySidebar compare">

* **Output Gallery sidebar:** Browse files and subfolders directly from your ComfyUI `output` directory without leaving the interface. Features dedicated cards for images, videos, audio, and 3D assets (`.glb`/`.gltf`), breadcrumb navigation, filename and prompt metadata search across subfolders, and persistent sorting.

  <img src="assets/gallery.png" alt="ComfySidebar Gallery controls overview">

* **Hotkeys on any keyboard layout:** Shortcuts such as `Q`, `Ctrl+Q` and `Alt+R` keep working while a non-Latin layout (for example Russian) is active. Non-Latin keys are treated as the Latin key in the same physical position, and typing in text fields is not affected. Can be turned off with **Fix non-ASCII keybinds** in the settings.

* **Preview action panel:** the fullscreen preview has a small panel with buttons to open the current image in its own workflow tab without closing the preview, to reveal the prompt it was generated with (a frosted panel over the bottom of the image, click again to hide it), and to delete it. The prompt view lists every node that carries text upstream of the image under the node's own name, first inputs first, each with its own copy button. When the run was seen live, workflow branches that never executed (for example a skipped refine pass) are left out. Text that nodes produced while running, such as an LLM's reply shown by a text or markdown display node (it is never stored in the PNG), is added in workflow order from the server's run history, so it is available for images made since ComfyUI was started.

* **Runtime preview mode** combined with workflow overview makes ComfyUI practical for running and monitoring workflows in a more streamlined, queue-oriented way.

  <img src="assets/runtime.png" alt="ComfySidebar runtime mode">

* **[NEW] Quick Workflow Picker** Allows you to quickly find and load an existing workflow from your collection by pressing `+` button on the workflow tab.

  <img src="assets/picker.png" alt="ComfySidebar quick picker">

## 🛠️ Installation

### ComfyUI Registry

Install directly from the ComfyUI Manager or run:

```bash
comfy node install comfy-sidebar
```

ComfySidebar is available on the [ComfyUI Registry](https://registry.comfy.org/publishers/soundslikethunder/nodes/comfy-sidebar).

### Manual installation

Clone the repository into your ComfyUI custom nodes directory:

```bash
cd /path/to/ComfyUI/custom_nodes
git clone https://github.com/m0rtus59/ComfyUI-ComfySidebar.git
```

Restart ComfyUI and refresh the browser.

## ⚙️ Settings

Open **Settings → Comfy Sidebar** to configure:

* Queue layout and column width
* Queue display mode
* Working node display
* Automatic cleanup of cancelled or failed jobs
* Sidebar tabs to hide
* Stock Job History replacement
* Graph button visibility
* Unified top bar layout
* Permanent deletion behavior
* Output Gallery sidebar toggle
* Fix non-ASCII keybinds (hotkeys on any keyboard layout)

## ⌨️ Controls

| Shortcut      | Action                                         |
| ------------- | ---------------------------------------------- |
| `Q`           | Toggle ComfySidebar*                            |
| `Ctrl+Q`      | Exclude the selected node from sidebar results* |
| `Alt+R`       | Renumber nodes in execution order*              |
| `Click`       | Open result preview                            |
| `Shift+Click` | Compare another result                         |
| `Ctrl+Click`  | Open the file location / alternative action    |

*You can see and change keybindings in **Settings → Keybinding**.

## 📝 Notes

ComfySidebar integrates with the ComfyUI frontend and depends on parts of its UI structure. Frontend changes in ComfyUI may require updates to this extension.

**Keyboard layouts:** the *Fix non-ASCII keybinds* option only re-maps keys that produce a non-ASCII character, so QWERTY, AZERTY and Dvorak users are not affected. It cannot help with layouts that type a *different ASCII* symbol on a key (for example, `+` where a US layout has `=`). ComfyUI's "edit keybinding" dialog still records the typed character, so switch to an English layout while rebinding a key.

## License

See [LICENSE](LICENSE).
