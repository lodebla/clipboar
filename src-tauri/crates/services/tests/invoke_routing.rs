//! Routing: every channel reaches exactly its controller method with validated,
//! normalized arguments, and the reply is the contract-validated one.
//!
//! Ported from `tests/unit/electron/ipc-validation.test.ts`: "desktop IPC handler
//! registration" (one route per channel), "valid renderer requests" (the
//! `FORWARDING` table) and the void/nullable reply forms.
mod invoke_common;

use clipboard_manager_host::json;
use desktop_contracts::Channel;
use invoke_common::*;
use serde_json::Value;
use std::collections::BTreeSet;

/// What a renderer must receive for `channel` when its controller returns the
/// default canned reply: the contract-validated reply as compact JSON text.
fn expected_reply(channel: Channel) -> String {
    if VOID_CHANNELS.contains(&channel) {
        return "null".to_owned();
    }
    let canned = ACCEPTED_REPLIES
        .get(channel.as_str())
        .unwrap_or_else(|| panic!("no accepted reply vector for {}", channel.as_str()));
    let validated = channel
        .parse_response(Some(canned))
        .expect("the canned reply is contract-valid")
        .expect("a non-void channel replies with a value");
    String::from_utf8(json::bytes(&validated)).expect("UTF-8")
}

// ipc-validation: "registers exactly one handler for every request channel".
#[test]
fn invoke_route_table_covers_every_channel() {
    let routed: BTreeSet<&str> = routes().iter().map(|r| r.channel.as_str()).collect();
    let all: BTreeSet<&str> = Channel::ALL.iter().map(|c| c.as_str()).collect();
    assert_eq!(Channel::ALL.len(), 61);
    assert_eq!(routed, all, "every channel needs a route row");
}

// ipc-validation: "forwards %j to its controller and returns the validated response".
#[tokio::test]
async fn invoke_routes_every_channel_to_its_controller_with_validated_arguments() {
    let harness = Harness::new();
    for route in routes() {
        let name = route.channel.as_str();
        harness.mock.clear();
        let reply = harness
            .call(home_surface(route.channel), route.channel, &route.request)
            .await
            .unwrap_or_else(|error| panic!("{name}: {error}"));
        let calls = harness.mock.calls();
        assert_eq!(calls.len(), 1, "{name}: exactly one controller call");
        assert_eq!(calls[0].method, route.method, "{name}: controller method");
        assert_eq!(
            canon(&calls[0].args),
            canon(&route.args),
            "{name}: controller arguments"
        );
        assert_eq!(reply, expected_reply(route.channel), "{name}: reply text");
    }
}

#[tokio::test]
async fn invoke_void_channels_reply_null_and_value_channels_do_not() {
    let harness = Harness::new();
    for channel in Channel::ALL {
        let reply = harness
            .call(home_surface(*channel), *channel, &valid_request(*channel))
            .await
            .unwrap_or_else(|error| panic!("{}: {error}", channel.as_str()));
        if VOID_CHANNELS.contains(channel) {
            assert_eq!(reply, "null", "{}", channel.as_str());
        } else if !NULLABLE_CHANNELS.contains(channel) {
            // Nullable channels may legitimately answer `null`; they have their own test.
            assert_ne!(reply, "null", "{}", channel.as_str());
        }
    }
}

#[tokio::test]
async fn invoke_nullable_channels_reply_null_when_the_controller_has_no_value() {
    let harness = Harness::new();
    for channel in NULLABLE_CHANNELS {
        harness.mock.clear();
        harness.mock.reply_with(channel, Value::Null);
        let reply = harness
            .call(home_surface(channel), channel, &valid_request(channel))
            .await
            .unwrap_or_else(|error| panic!("{}: {error}", channel.as_str()));
        assert_eq!(reply, "null", "{}", channel.as_str());
        assert_eq!(harness.mock.calls().len(), 1, "{}", channel.as_str());
    }
}

#[tokio::test]
async fn invoke_replies_are_compact_javascript_json() {
    let harness = Harness::new();
    let reply = harness
        .call(
            home_surface(Channel::HistoryQuery),
            Channel::HistoryQuery,
            &valid_query(),
        )
        .await
        .expect("history:query");
    assert!(!reply.contains(char::is_whitespace), "compact: {reply}");
    assert!(
        reply.contains("\"revision\":3,") && reply.contains("\"token\":2,"),
        "integral numbers carry no fraction: {reply}"
    );
    assert_eq!(parse_reply(&reply)["success"], true);
}

// The contract vectors of the TypeScript oracle: each request the oracle
// accepts reaches a controller once; each request it rejects never does.
#[tokio::test]
async fn invoke_accepts_and_rejects_the_contract_request_vectors() {
    let fixture = fixture();
    let harness = Harness::new();
    let mut accepted = 0;
    let mut rejected = 0;
    for case in fixture["cases"].as_array().expect("cases") {
        let name = case["channel"].as_str().expect("channel");
        let channel = *Channel::ALL
            .iter()
            .find(|c| c.as_str() == name)
            .expect("a known channel");
        for vector in case["requests"].as_array().expect("requests") {
            if vector["inputUndefined"] == true {
                continue;
            }
            let request = &vector["input"];
            // `overlay:get-state` is also bound to the caller's own overlay.
            let surface = if channel == Channel::OverlayGetState && request["surface"] == "quick-armory" {
                desktop_contracts::Surface::Armory
            } else {
                home_surface(channel)
            };
            harness.mock.clear();
            let outcome = harness.call(surface, channel, request).await;
            if vector["accept"] == true {
                outcome.unwrap_or_else(|error| panic!("{name} {request}: {error}"));
                assert_eq!(harness.mock.calls().len(), 1, "{name} {request}");
                accepted += 1;
            } else {
                let error = outcome.expect_err(&format!("{name} {request} must be rejected"));
                assert_eq!(error.code, "INVALID_IPC_PAYLOAD", "{name} {request}");
                assert!(harness.mock.calls().is_empty(), "{name} {request}: reached a controller");
                rejected += 1;
            }
        }
    }
    assert!(accepted >= 61 && rejected >= 61, "{accepted} accepted, {rejected} rejected");
}
