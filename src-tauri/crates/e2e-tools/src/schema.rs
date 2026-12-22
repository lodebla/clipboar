//! The JSON Schema of the spec (`seed-profile --print-schema`).

/// JSON Schema (draft 2020-12) of the seed spec, with worked examples for every
/// E2E seed family: encrypted profile, dated and file clips with settings and
/// commands, the scale/performance bulk seeds, and the store benchmark's root.
pub const SCHEMA: &str = include_str!("../schema/seed-spec.schema.json");

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        command::{ITEM_FIELDS, parse_command},
        generate::Generator,
        spec::Spec,
    };
    use desktop_contracts::{DesktopSurfaceSettings, SharedSettings};
    use serde_json::{Value, json};
    use std::collections::BTreeSet;

    fn schema() -> Value {
        serde_json::from_str(SCHEMA).expect("the schema is valid JSON")
    }

    fn names<I: IntoIterator<Item = S>, S: Into<String>>(names: I) -> BTreeSet<String> {
        names.into_iter().map(Into::into).collect()
    }

    fn properties(node: &Value) -> BTreeSet<String> {
        names(node["properties"].as_object().unwrap().keys().cloned())
    }

    /// The field list of serde's ``unknown field `x`, expected one of `a`, `b` `` message.
    fn expected_fields(message: &str) -> BTreeSet<String> {
        names(message.split('`').skip(1).step_by(2).skip(1))
    }

    fn unknown_field_error(spec: Value) -> String {
        Spec::from_value(&spec).unwrap_err().message
    }

    #[test]
    fn schema_properties_match_what_the_parser_accepts() {
        let schema = schema();
        let defs = &schema["$defs"];
        assert_eq!(
            properties(&schema),
            expected_fields(&unknown_field_error(json!({"zzz": 1})))
        );
        for (path, definition) in [("encryption", "encryption"), ("settings", "settings")] {
            assert_eq!(
                properties(&defs[definition]),
                expected_fields(&unknown_field_error(json!({path: {"zzz": 1}}))),
                "{definition}"
            );
        }
        let generator = Generator::from_value(&json!({"zzz": 1})).unwrap_err();
        assert_eq!(properties(&defs["generator"]), expected_fields(&generator));
        assert_eq!(properties(&defs["item"]), names(ITEM_FIELDS.iter().copied()));
        for (definition, defaults) in [
            ("shared", serde_json::to_value(SharedSettings::default()).unwrap()),
            (
                "desktop",
                serde_json::to_value(DesktopSurfaceSettings::default()).unwrap(),
            ),
        ] {
            assert_eq!(
                properties(&defs[definition]),
                names(defaults.as_object().unwrap().keys().cloned()),
                "{definition}"
            );
        }
    }

    #[test]
    fn schema_commands_match_the_command_parser() {
        let variants = schema()["$defs"]["command"]["oneOf"].as_array().unwrap().clone();
        assert_eq!(variants.len(), 9);
        for variant in variants {
            let name = variant["properties"]["type"]["const"].as_str().unwrap();
            let error = parse_command(&json!({"type": name, "zzz": 1})).unwrap_err();
            let mut fields = properties(&variant);
            fields.remove("type");
            assert_eq!(fields, expected_fields(&error), "{name}: {error}");
        }
    }

    #[test]
    fn every_example_is_a_valid_spec() {
        let schema = schema();
        let examples = schema["examples"].as_array().unwrap();
        assert_eq!(examples.len(), 4);
        for example in examples {
            let spec = Spec::from_value(example).unwrap_or_else(|error| panic!("{error}"));
            for generator in &spec.generators {
                generator.check(1_800_000_000_000.0).unwrap();
            }
        }
    }

    #[test]
    fn the_benchmark_example_follows_the_store_benchmark_preparation() {
        let spec = Spec::from_value(&schema()["examples"][3]).unwrap();
        let [texts, images] = &spec.generators[..] else {
            panic!("two generators expected");
        };
        let now = 1_800_000_000_000.0;
        for index in [0u32, 1, 2, 3, 101, 9999] {
            let clip = texts.item(index, 5.0);
            let kind = if index % 3 == 0 {
                "benchmark needle"
            } else {
                "repository sample"
            };
            assert_eq!(
                clip.content,
                format!("Text {index} {kind} {}", "ordinary text content ".repeat(8))
            );
            assert_eq!(clip.id, format!("text-{index}"));
            assert_eq!(clip.is_pinned, index % 101 == 0);
            assert_eq!(clip.timestamp, now - f64::from(index));
        }
        assert_eq!((texts.count(), images.count()), (10_000, 500));
        assert_eq!(images.item(7, 5.0).timestamp, now - 7.0);
    }
}
