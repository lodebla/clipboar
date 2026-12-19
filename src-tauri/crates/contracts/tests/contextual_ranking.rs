use desktop_contracts::{Channel, DesktopSurfaceSettings, ipc::parse_event};
use serde_json::{Value, json};

#[test]
fn desktop_ranking_setting_is_optional_on_full_replies_and_strictly_boolean() {
    let defaults = serde_json::to_value(DesktopSurfaceSettings::default()).unwrap();
    assert!(defaults.get("contextualRanking").is_none());
    let legacy: DesktopSurfaceSettings = serde_json::from_value(defaults.clone()).unwrap();
    assert!(!legacy.contextual_ranking);
    for value in [
        json!(false),
        json!(true),
        json!(null),
        json!("true"),
        json!(1),
    ] {
        let patch = json!({ "contextualRanking": value });
        let mut reply = defaults.clone();
        reply["contextualRanking"] = value.clone();
        assert_eq!(
            Channel::SettingsUpdateDesktop.parse_request(&patch).is_ok(),
            value.is_boolean()
        );
        assert_eq!(
            Channel::SettingsGetDesktop
                .parse_response(Some(&reply))
                .is_ok(),
            value.is_boolean()
        );
        assert_eq!(legacy.merge(&patch).contextual_ranking, value == true);
    }
    assert!(
        Channel::SettingsGetDesktop
            .parse_response(Some(&defaults))
            .is_ok()
    );
}

#[test]
fn suggested_ids_have_the_same_strict_shape_in_replies_and_events() {
    let valid = json!(["second", "first", "🐗".repeat(128)]);
    let nine: Vec<String> = (0..9).map(|id| id.to_string()).collect();
    for (ids, visible, accepted) in [
        (valid, true, true),
        (json!(["one"]), false, false),
        (json!([]), true, false),
        (json!(["one", "one"]), true, false),
        (json!([" "]), true, false),
        (json!(["🐗".repeat(129)]), true, false),
        (json!(nine), true, false),
        (json!([1]), true, false),
        (Value::Null, true, false),
    ] {
        let state = json!({
            "surface": "tooltip", "visible": visible, "pasteWarmup": null,
            "target": { "label": "Editor", "adapter": "window-keystroke", "capturedAt": 3, "suggestedIds": ids },
        });
        let reply = Channel::OverlayGetState.parse_response(Some(&state));
        let event = parse_event(
            "overlay-state:changed",
            &json!({ "type": "overlay-state-changed", "state": state }),
        );
        assert_eq!(reply.is_ok(), accepted, "{state}");
        assert_eq!(event.is_ok(), accepted, "{state}");
        if accepted {
            assert_eq!(reply.unwrap().unwrap(), state);
            assert_eq!(event.unwrap()["state"], state);
        }
    }
}
