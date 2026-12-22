fn main() {
    // Native messaging stdout is protocol-only; panics must never disclose data.
    std::panic::set_hook(Box::new(|_| {}));
    clipboard_manager_host::runtime::run();
}
