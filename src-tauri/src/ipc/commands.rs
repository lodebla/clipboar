use super::authz;
use super::state::{AppState, runtime_unavailable};
use desktop_contracts::{Channel, DesktopResult, Surface};
use desktop_services::invoke::{error_text, invalid_ipc_payload};
use std::sync::Arc;
use tauri::ipc::Invoke;
use tauri::{Manager, Runtime, WebviewWindow};

/// Authenticates the calling window and runs the request on the dispatcher that
/// serves its surface. The setup window reaches only the first-run dispatcher, the
/// overlays and the settings window only the runtime dispatcher, and the OCR window
/// nothing: its single command is `ocr_complete`.
async fn serve<R: Runtime>(
    window: &WebviewWindow<R>,
    channel: Channel,
    request_json: &str,
) -> DesktopResult<String> {
    let state: Arc<AppState> = window
        .try_state::<Arc<AppState>>()
        .map(|state| state.inner().clone())
        .ok_or_else(runtime_unavailable)?;
    let caller = authz::authenticate(window, state.registry())?;
    match caller.surface {
        Surface::ProfileSetup => {
            let setup = state.setup().ok_or_else(invalid_ipc_payload)?;
            setup.invoke(caller.surface, channel, request_json).await
        }
        Surface::Tooltip | Surface::Armory | Surface::Settings => {
            let dispatcher = state.dispatcher().ok_or_else(runtime_unavailable)?;
            dispatcher
                .invoke(caller.surface, channel, request_json)
                .await
        }
        Surface::OcrRuntime => Err(invalid_ipc_payload()),
    }
}

/// The body of every channel command: `Ok(reply JSON text)` or `Err("<CODE>: <message>")`.
async fn dispatch<R: Runtime>(
    window: &WebviewWindow<R>,
    channel: Channel,
    request_json: &str,
) -> Result<String, String> {
    serve(window, channel, request_json)
        .await
        .map_err(|error| error_text(&error))
}

/// Expands the command table into one `#[tauri::command]` per channel, the table of
/// them, the exhaustive channel check and the invoke handler.
macro_rules! channel_commands {
    ($($command:ident => $channel:ident),+ $(,)?) => {
        $(
            #[tauri::command]
            async fn $command<R: Runtime>(
                window: WebviewWindow<R>,
                request_json: String,
            ) -> Result<String, String> {
                dispatch(&window, Channel::$channel, &request_json).await
            }
        )+

        /// Every channel command with its channel, in contract order.
        pub const CHANNEL_COMMANDS: &[(&str, Channel)] =
            &[$((stringify!($command), Channel::$channel)),+];

        /// Whether `channel` has a command. The match names every channel, so a
        /// channel added to the contracts without a table row does not compile.
        pub fn has_command(channel: Channel) -> bool {
            match channel {
                $(Channel::$channel => true,)+
            }
        }

        /// The invoke handler: every channel command plus the private commands.
        pub fn handler<R: Runtime>() -> impl Fn(Invoke<R>) -> bool + Send + Sync + 'static {
            tauri::generate_handler![$($command,)+ super::ocr_command::ocr_complete]
        }
    };
}

command_table!(channel_commands);
