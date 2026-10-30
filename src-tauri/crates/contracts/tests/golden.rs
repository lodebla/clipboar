use desktop_contracts::sync::*;
use desktop_contracts::{self as contracts, *};
use serde_json::Value;
// Compare the actual compatibility representation, not serde's float/integer Number boxes.
macro_rules! json {
    ($($value:tt)+) => {{
        clipboard_manager_host::json::parse(&clipboard_manager_host::json::bytes(&serde_json::json!($($value)+))).unwrap()
    }};
}
use std::path::PathBuf;
fn fixture(name: &str) -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../fixtures")
        .join(name);
    clipboard_manager_host::json::parse(&std::fs::read(path).expect("committed TS fixture"))
        .expect("fixture JSON")
}
#[test]
fn frozen_channel_registry_and_all_request_response_vectors() {
    let fixture = fixture("ipc-settings-category/ipc.json");
    assert_eq!(
        json!(Channel::ALL.iter().map(|c| c.as_str()).collect::<Vec<_>>()),
        fixture["channels"]
    );
    for case in fixture["cases"].as_array().unwrap() {
        let channel: Channel = serde_json::from_value(case["channel"].clone()).unwrap();
        for request in case["requests"].as_array().unwrap() {
            let result = if request["inputUndefined"] == true {
                Err(DesktopError::invalid("undefined request"))
            } else {
                channel.parse_request(&request["input"])
            };
            assert_eq!(
                result.is_ok(),
                request["accept"] == true,
                "{} request {}",
                channel.as_str(),
                request["input"]
            );
            if let Ok(value) = result {
                assert_eq!(
                    json!(value),
                    request["expected"],
                    "{} normalized request",
                    channel.as_str()
                );
            }
        }
        for response in case["responses"].as_array().unwrap() {
            let result = channel.parse_response(if response["inputUndefined"] == true {
                None
            } else {
                response.get("input")
            });
            assert_eq!(
                result.is_ok(),
                response["accept"] == true,
                "{} response {}",
                channel.as_str(),
                response["input"]
            );
            if let Ok(value) = result {
                if response["expectedUndefined"] == true {
                    assert!(value.is_none());
                } else {
                    assert_eq!(
                        json!(value.unwrap()),
                        response["expected"],
                        "{} normalized response",
                        channel.as_str()
                    );
                }
            }
        }
    }
    for event in fixture["events"].as_array().unwrap() {
        for vector in event["cases"].as_array().unwrap() {
            let actual =
                contracts::ipc::parse_event(event["channel"].as_str().unwrap(), &vector["input"]);
            assert_eq!(actual.is_ok(), vector["accept"] == true);
            if let Ok(value) = actual {
                assert_eq!(json!(value), vector["expected"]);
            }
        }
    }
}
#[test]
fn hlc_merge_lineage_slot_and_tombstone_vectors() {
    let fixture = fixture("sync-merge/vectors.json");
    for case in fixture["cases"].as_array().unwrap() {
        let operations: Vec<SyncOperation> =
            serde_json::from_value(case["operations"].clone()).unwrap();
        let actual = merge_operations(&SyncReplicaState::default(), &operations).unwrap();
        assert_eq!(json!(actual), case["result"], "{}", case["name"]);
        assert_eq!(
            json!(materialize_quick_slots(&actual.state)),
            case["slots"],
            "{} slots",
            case["name"]
        );
        assert_eq!(
            json!(compact_tombstones(
                &actual.state,
                std::slice::from_ref(&actual.state.vector)
            )),
            case["compacted"],
            "{} compacted",
            case["name"]
        );
        for (id, expected) in case["lineages"].as_object().unwrap() {
            assert_eq!(
                json!(effective_replacement_lineage(&actual.state.registers, id)),
                *expected
            );
        }
    }
    for vector in fixture["hlc"].as_array().unwrap() {
        let a: HybridLogicalClock = serde_json::from_value(vector["a"].clone()).unwrap();
        let b: HybridLogicalClock = serde_json::from_value(vector["b"].clone()).unwrap();
        let order = match compare_hybrid_logical_clock(&a, &b) {
            std::cmp::Ordering::Less => -1,
            std::cmp::Ordering::Equal => 0,
            std::cmp::Ordering::Greater => 1,
        };
        assert_eq!(json!(order), vector["order"]);
    }
    for vector in fixture["localClocks"].as_array().unwrap() {
        let values: RevisionVector = serde_json::from_value(vector["vector"].clone()).unwrap();
        assert_eq!(
            json!(
                next_local_clock(
                    &values,
                    vector["actorId"].as_str().unwrap(),
                    vector["now"].as_f64().unwrap()
                )
                .unwrap()
            ),
            vector["clock"]
        );
    }
    for vector in fixture["decodes"].as_array().unwrap() {
        assert_eq!(
            json!(clipboard_manager_host::protocol::decode_base64(
                vector["input"].as_str().unwrap()
            )),
            vector["output"]
        );
    }
    for vector in fixture["envelopes"].as_array().unwrap() {
        assert_eq!(
            json!(SyncEnvelope::parse(vector["input"].clone())),
            vector["result"]
        );
    }
    for vector in fixture["operations"].as_array().unwrap() {
        assert_eq!(
            json!(SyncOperation::parse(vector["input"].clone())),
            vector["result"]
        );
    }
    for vector in fixture["clockParsers"].as_array().unwrap() {
        assert_eq!(
            json!(parse_hybrid_logical_clock(&vector["input"])),
            vector["result"]
        );
    }
}
#[test]
fn javascript_categories_and_regex_vectors() {
    let fixture = fixture("ipc-settings-category/category.json");
    for vector in fixture["rules"].as_array().unwrap() {
        assert_eq!(
            json!(CategoryRule::parse(&vector["input"])),
            vector["result"]
        );
    }
    let rule = CategoryRule::parse(&fixture["rules"][0]["input"]).unwrap();
    for vector in fixture["content"].as_array().unwrap() {
        let content = vector["content"].as_str().unwrap();
        assert_eq!(
            json!(contracts::category::detect_language(content)),
            vector["language"],
            "{content}"
        );
        assert_eq!(
            json!(contracts::category::identify_category(content, &[])),
            vector["category"],
            "{content}"
        );
        assert_eq!(
            json!(contracts::category::identify_category(
                content,
                std::slice::from_ref(&rule)
            )),
            vector["customCategory"],
            "{content}"
        );
    }
    for vector in fixture["repeated"].as_array().unwrap() {
        assert_eq!(
            json!(contracts::category::identify_category(
                "hello",
                std::slice::from_ref(&rule)
            )),
            *vector
        );
    }
    for vector in fixture["colors"].as_array().unwrap() {
        assert_eq!(
            contracts::category::is_color(vector["input"].as_str().unwrap()),
            vector["result"] == true,
            "{}",
            vector["input"]
        );
    }
    for vector in fixture["unicode"].as_array().unwrap() {
        let rule = CategoryRule::parse(&vector["rule"]).expect("TS accepts this Unicode property");
        assert_eq!(
            json!(contracts::category::identify_category(
                vector["content"].as_str().unwrap(),
                &[rule]
            )),
            vector["result"]
        );
    }
}
#[test]
fn settings_defaults_and_normalization_vectors() {
    let fixture = fixture("ipc-settings-category/settings.json");
    assert_eq!(json!(SharedSettings::default()), fixture["shared"]);
    assert_eq!(json!(DesktopSurfaceSettings::default()), fixture["desktop"]);
    for vector in fixture["sharedCases"].as_array().unwrap() {
        assert_eq!(
            json!(SharedSettings::default().merge(&vector["patch"])),
            vector["result"]
        );
        assert_eq!(
            json!(contracts::settings::normalize_sync_settings_patch(
                &vector["patch"]
            )),
            vector["syncPatch"]
        );
    }
    for vector in fixture["desktopCases"].as_array().unwrap() {
        let base = vector
            .get("base")
            .map(|v| serde_json::from_value::<DesktopSurfaceSettings>(v.clone()).unwrap())
            .unwrap_or_default();
        assert_eq!(json!(base.merge(&vector["patch"])), vector["result"]);
    }
}
#[test]
fn request_utf16_size_limits_and_surface_authorization() {
    assert!(
        Channel::CryptoUnlock
            .parse_request(&json!({"passphrase":"😀".repeat(2048)}))
            .is_ok()
    );
    assert!(
        Channel::CryptoUnlock
            .parse_request(&json!({"passphrase":"😀".repeat(2049)}))
            .is_err()
    );
    assert!(
        Channel::HistoryReplaceContent
            .parse_request(&json!({"id":"a","content":"x".repeat(1024*1024)}))
            .is_err()
    );
    assert!(!Channel::CryptoLock.allowed(Surface::Tooltip));
    assert!(Channel::CryptoLock.allowed(Surface::Settings));
    for channel in Channel::ALL {
        assert!(!channel.allowed(Surface::OcrRuntime));
    }
}
#[test]
fn signed_zero_clock_is_equal_and_counters_exhaust_safely() {
    let a = HybridLogicalClock {
        wall_time: -0.0,
        counter: -0.0,
        actor_id: "a".into(),
    };
    let mut b = a.clone();
    b.wall_time = 0.0;
    b.counter = 0.0;
    assert!(compare_hybrid_logical_clock(&a, &b).is_eq());
    let vector = RevisionVector::from([(
        "a".into(),
        Revision {
            wall_time: 1.0,
            counter: 9_007_199_254_740_991.0,
        },
    )]);
    assert!(next_local_clock(&vector, "a", 1.0).is_err());
}

#[test]
fn armory_slot_collision_mode_selection_and_category_lanes() {
    for vector in fixture("ipc-settings-category/armory.json")["cases"]
        .as_array()
        .unwrap()
    {
        let snapshot: HistoryCatalogSnapshot =
            serde_json::from_value(vector["snapshot"].clone()).unwrap();
        let slots: Vec<QuickSlot> = serde_json::from_value(vector["slots"].clone()).unwrap();
        let result = build_quick_armory_session(
            &snapshot,
            &slots,
            vector["mode"].as_str().unwrap(),
            vector["historyLimit"].as_f64().unwrap(),
            vector["colorCategory"] == true,
        );
        assert_eq!(json!(result), vector["result"]);
    }
}

#[test]
fn json_equality_matches_javascript_numbers_without_serializing_trees() {
    assert!(!equal_json(
        &serde_json::json!(-0.0),
        &serde_json::json!(0.0)
    ));
    assert!(equal_json(
        &serde_json::json!({"n":[1,2.0]}),
        &serde_json::json!({"n":[1.0,2]})
    ));
    assert!(!equal_json(
        &serde_json::json!({"n":1}),
        &serde_json::json!({"n":1,"other":true})
    ));
    assert!(contracts::settings::valid_sync_settings_patch(
        &SharedSettings::default(),
        &json!({"historyLimit":12,"retentionDays":0})
    ));
    assert!(!contracts::settings::valid_sync_settings_patch(
        &SharedSettings::default(),
        &json!({"historyLimit":12.1})
    ));
}

#[test]
fn native_capture_constructor_preserves_literal_marker_and_nested_fields() {
    let marker = "\u{FDD0}d800 😀";
    let path = format!("C:\\clips\\{marker}.txt");
    let inputs = [
        serde_json::json!({"id":marker,"positionId":marker,"timestamp":1,"type":"text","content":format!("Native {marker}\n\u{0001}"),"language":"rust","isPinned":false,"source":"desktop","searchableText":marker,"customCategory":marker,"exclusiveCategory":marker,"sourceContext":{"domain":"example.com","pageTitle":marker,"faviconUrl":"https://example.com/icon.png"}}),
        serde_json::json!({"id":"file","timestamp":1,"type":"file","content":path,"isPinned":false,"source":"desktop","files":[{"path":path,"name":marker,"size":1,"extension":"txt","preview":{"kind":"text","text":marker}}],"sourceApp":{"name":marker,"executable":format!("C:\\apps\\{marker}.exe"),"windowTitle":marker}}),
    ];
    for input in inputs {
        let item = ClipboardItem::from_native(serde_json::from_value(input.clone()).unwrap());
        let bytes = clipboard_manager_host::json::bytes(&serde_json::to_value(&item).unwrap());
        assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap(), input);
        let loaded: ClipboardItem =
            serde_json::from_value(clipboard_manager_host::json::parse(&bytes).unwrap()).unwrap();
        assert_eq!(
            loaded, item,
            "deserializing a lossless model must not encode it again"
        );
    }
}

#[test]
fn native_query_constructor_preserves_literal_marker() {
    let marker = "\u{FDD0}dc0aΣ";
    let input = serde_json::json!({"clientId":marker,"token":0,"query":marker,"category":marker,"filters":{"date":"all","pin":"all","source":"all","language":marker,"app":marker,"format":marker},"offset":0,"limit":30});
    let query = HistoryQuery::from_native(serde_json::from_value(input.clone()).unwrap());
    let bytes = clipboard_manager_host::json::bytes(&serde_json::to_value(&query).unwrap());
    assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap(), input);
    let loaded: HistoryQuery =
        serde_json::from_value(clipboard_manager_host::json::parse(&bytes).unwrap()).unwrap();
    assert_eq!(loaded, query);
}
