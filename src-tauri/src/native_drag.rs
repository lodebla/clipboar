//! Outgoing file drags from the Tooltip. The IPC future resolves only after the
//! native drag ends, so ImageDragService can remove its private export safely.
use async_trait::async_trait;
use desktop_contracts::{DesktopError, DesktopResult};
use desktop_platform::drag::NativeDragPort;
use std::io::Cursor;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Manager, Runtime};
use tokio::sync::oneshot;

use crate::registry::LABEL_TOOLTIP;

pub struct TauriNativeDrag<R: Runtime> {
    app: AppHandle<R>,
    active: Arc<AtomicBool>,
}

impl<R: Runtime> TauriNativeDrag<R> {
    pub fn new(app: AppHandle<R>) -> Self {
        Self { app, active: Arc::new(AtomicBool::new(false)) }
    }

    pub fn is_active(&self) -> bool {
        self.active.load(Ordering::Acquire)
    }
}

fn failed() -> DesktopError {
    DesktopError::new("IMAGE_DRAG_FAILED", "The native image drag could not complete")
}

/// GTK can signal destruction after an ended drag. Only one terminal signal
/// may settle the waiter, and the active flag follows the OS operation rather
/// than the lifetime of the renderer waiting for IPC.
struct Completion {
    sender: std::sync::Mutex<Option<oneshot::Sender<DesktopResult<()>>>>,
    active: Arc<AtomicBool>,
}

impl Completion {
    fn finish(&self, result: DesktopResult<()>) {
        if let Some(sender) = self.sender.lock().unwrap_or_else(std::sync::PoisonError::into_inner).take() {
            self.active.store(false, Ordering::Release);
            let _ = sender.send(result);
        }
    }
}

#[async_trait]
impl<R: Runtime> NativeDragPort for TauriNativeDrag<R> {
    async fn start_drag(&self, file: &Path, icon: &image::DynamicImage) -> DesktopResult<()> {
        let window = self.app.get_webview_window(LABEL_TOOLTIP).ok_or_else(failed)?;
        let file = std::fs::canonicalize(file).map_err(|_| failed())?;
        let mut png = Cursor::new(Vec::new());
        icon.write_to(&mut png, image::ImageFormat::Png).map_err(|_| failed())?;
        let png = png.into_inner();
        if self.active.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire).is_err() {
            return Err(DesktopError::new("IMAGE_DRAG_BUSY", "An image drag is already active"));
        }
        let (sender, receiver) = oneshot::channel();
        let completion = Arc::new(Completion { sender: std::sync::Mutex::new(Some(sender)), active: Arc::clone(&self.active) });
        let task_completion = Arc::clone(&completion);
        if self.app.run_on_main_thread(move || {
            if let Err(error) = begin(&window, file, png, Arc::clone(&task_completion)) {
                task_completion.finish(Err(error));
            }
        }).is_err() {
            completion.finish(Err(failed()));
        }
        receiver.await.map_err(|_| failed())?
    }
}

#[cfg(target_os = "linux")]
fn begin<R: Runtime>(
    window: &tauri::WebviewWindow<R>,
    file: std::path::PathBuf,
    png: Vec<u8>,
    completion: Arc<Completion>,
) -> DesktopResult<()> {
    use gtk::gdk;
    use gtk::glib::SignalHandlerId;
    use gtk::prelude::*;
    use std::cell::RefCell;
    use std::rc::Rc;

    let window = window.gtk_window().map_err(|_| failed())?;
    let uri = url::Url::from_file_path(&file).map_err(|_| failed())?.to_string();
    let loader = gtk::gdk_pixbuf::PixbufLoader::new();
    loader.write(&png).and_then(|()| loader.close()).map_err(|_| failed())?;
    let pixbuf = loader.pixbuf().ok_or_else(failed)?;
    window.drag_source_set(gdk::ModifierType::BUTTON1_MASK, &[], gdk::DragAction::COPY);
    window.drag_source_add_uri_targets();
    let handlers: Rc<RefCell<Vec<SignalHandlerId>>> = Rc::new(RefCell::new(Vec::new()));
    handlers.borrow_mut().push(window.connect_drag_data_get(move |_, _, data, _, _| {
        data.set_uris(&[uri.as_str()]);
    }));

    // drop-performed precedes drag-data-get and the target's transfer. Keep the
    // URI provider and private file alive until GTK's drag-end, including cancel.
    let end_handlers = Rc::clone(&handlers);
    let end_completion = Arc::clone(&completion);
    handlers.borrow_mut().push(window.connect_drag_end(move |window, _| {
        for id in end_handlers.borrow_mut().drain(..) { window.disconnect(id); }
        window.drag_source_unset();
        end_completion.finish(Ok(()));
    }));
    let destroy_handlers = Rc::clone(&handlers);
    let destroy_completion = Arc::clone(&completion);
    handlers.borrow_mut().push(window.connect_destroy(move |window| {
        for id in destroy_handlers.borrow_mut().drain(..) { window.disconnect(id); }
        destroy_completion.finish(Err(failed()));
    }));

    let context = window.drag_source_get_target_list().and_then(|targets| {
        window.drag_begin_with_coordinates(&targets, gdk::DragAction::COPY, 1, None, -1, -1)
    });
    match context {
        Some(context) => {
            context.drag_set_icon_pixbuf(&pixbuf, 0, 0);
            Ok(())
        }
        None => {
            for id in handlers.borrow_mut().drain(..) { window.disconnect(id); }
            window.drag_source_unset();
            Err(failed())
        }
    }
}

#[cfg(windows)]
fn begin<R: Runtime>(
    window: &tauri::WebviewWindow<R>,
    file: std::path::PathBuf,
    png: Vec<u8>,
    completion: Arc<Completion>,
) -> DesktopResult<()> {
    // DoDragDrop is synchronous on Windows: it returns after the drop/cancel
    // loop. The callback and all borrowed window state remain on the GUI thread.
    drag::start_drag(window, drag::DragItem::Files(vec![file]), drag::Image::Raw(png), move |_, _| {
        completion.finish(Ok(()));
    }, drag::Options { skip_animatation_on_cancel_or_failure: true, ..Default::default() }).map_err(|_| failed())
}

#[cfg(not(any(windows, target_os = "linux")))]
fn begin<R: Runtime>(
    _window: &tauri::WebviewWindow<R>,
    _file: std::path::PathBuf,
    _png: Vec<u8>,
    _completion: Arc<Completion>,
) -> DesktopResult<()> {
    Err(DesktopError::new("IMAGE_DRAG_UNSUPPORTED", "Native image dragging is unavailable on this platform"))
}
