//! The `seed-profile` command line.
//!
//! ```text
//! seed-profile --user-data <DIR> --spec <FILE|-> [--verbose]
//! seed-profile --print-schema
//! seed-profile --print-example <N>
//! ```
//!
//! [`run`] is the whole program over injected streams, so tests drive it in
//! process; the binary only wires the real standard streams.
use crate::{
    error::{SPEC_UNREADABLE, SeedError, USAGE},
    schema::SCHEMA,
    seed::{now_ms, seed_profile},
    spec::Spec,
};
use clipboard_manager_host::json;
use serde_json::{Map, Value};
use std::{
    ffi::OsString,
    io::{self, Read, Write},
    path::PathBuf,
};

/// The `--help` text.
pub const HELP: &str = "\
seed-profile: writes a real ClipBoard Manager profile for the E2E and performance harnesses

USAGE:
    seed-profile --user-data <DIR> --spec <FILE|-> [--verbose]
    seed-profile --print-schema
    seed-profile --print-example <N>
    seed-profile --help

OPTIONS:
    --user-data <DIR>  the application's userData directory: the history is written to
                       <DIR>/profile and the per-device settings to <DIR>/settings.
                       An existing profile is extended. Use a fresh directory for a clean
                       seed: a run that fails midway keeps what it already committed.
    --spec <FILE|->    the JSON spec (`-` reads standard input)
    --verbose          print per-phase wall times to standard error
    --print-schema     print the JSON Schema of the spec, with examples
    --print-example <N>
                       print example spec N of the schema as a ready-to-run spec:
                       0 encrypted profile, 1 dated and file clips with commands and
                       settings, 2 scale and performance bulk seed, 3 store benchmark mix
    -h, --help         print this help

OUTPUT:
    Success exits 0 and prints one JSON line on standard output:
        {\"ok\":true,\"revision\":N,\"added\":N,\"mode\":\"plain|encrypted\",\"profileId\":\"...\"}
    plus \"recoveryKey\" when an encrypted profile generated its recovery key.
    Failure exits 1 (2 for a malformed command line) and prints {\"ok\":false,\"error\":\"CODE\"}
    on standard output and the reason on standard error.
";

/// Where the spec comes from.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum SpecSource {
    /// `--spec -`.
    Stdin,
    /// `--spec <file>`.
    File(PathBuf),
}

/// A parsed command line.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Invocation {
    /// `--help`.
    Help,
    /// `--print-schema`.
    PrintSchema,
    /// `--print-example <N>`.
    PrintExample(usize),
    /// Seed `user_data` from `spec`.
    Seed {
        /// `--user-data`.
        user_data: PathBuf,
        /// `--spec`.
        spec: SpecSource,
        /// `--verbose`.
        verbose: bool,
    },
}

fn usage(message: impl Into<String>) -> SeedError {
    SeedError::usage(message)
}

/// Parses the arguments after the program name.
pub fn parse_args<I: IntoIterator<Item = OsString>>(args: I) -> Result<Invocation, SeedError> {
    let mut args = args.into_iter();
    let mut user_data: Option<PathBuf> = None;
    let mut spec: Option<SpecSource> = None;
    let (mut verbose, mut schema, mut help) = (false, false, false);
    let mut example: Option<usize> = None;
    while let Some(argument) = args.next() {
        let text = argument.to_str();
        let (name, inline) = match text {
            Some("-h") => ("help", None),
            Some(text) => match text.strip_prefix("--") {
                Some(option) => match option.split_once('=') {
                    Some((name, value)) => (name, Some(OsString::from(value))),
                    None => (option, None),
                },
                None => {
                    return Err(usage(format!("unexpected argument `{text}`")));
                }
            },
            None => return Err(usage("unexpected non-UTF-8 argument")),
        };
        let flag = match name {
            "help" => Some(&mut help),
            "print-schema" => Some(&mut schema),
            "verbose" => Some(&mut verbose),
            _ => None,
        };
        if let Some(flag) = flag {
            if inline.is_some() {
                return Err(usage(format!("`--{name}` takes no value")));
            }
            *flag = true;
            continue;
        }
        if !["user-data", "spec", "print-example"].contains(&name) {
            return Err(usage(format!("unknown option `--{name}`")));
        }
        let value = match inline {
            Some(value) => value,
            None => args
                .next()
                .filter(|value| !value.to_string_lossy().starts_with("--"))
                .ok_or_else(|| usage(format!("`--{name}` needs a value")))?,
        };
        let duplicate = match name {
            "user-data" => user_data.replace(PathBuf::from(value)).is_some(),
            "print-example" => {
                let index = value
                    .to_str()
                    .and_then(|text| text.parse().ok())
                    .ok_or_else(|| usage("`--print-example` needs a number"))?;
                example.replace(index).is_some()
            }
            _ => {
                let source = if value == "-" {
                    SpecSource::Stdin
                } else {
                    SpecSource::File(PathBuf::from(value))
                };
                spec.replace(source).is_some()
            }
        };
        if duplicate {
            return Err(usage(format!("`--{name}` is given twice")));
        }
    }
    if help {
        return Ok(Invocation::Help);
    }
    if schema || example.is_some() {
        if user_data.is_some() || spec.is_some() || verbose || (schema && example.is_some()) {
            return Err(usage(
                "`--print-schema` and `--print-example` cannot be combined with other options",
            ));
        }
        return Ok(match example {
            Some(index) => Invocation::PrintExample(index),
            None => Invocation::PrintSchema,
        });
    }
    Ok(Invocation::Seed {
        user_data: user_data.ok_or_else(|| usage("`--user-data` is required"))?,
        spec: spec.ok_or_else(|| usage("`--spec` is required"))?,
        verbose,
    })
}

/// The standard streams of a run.
pub struct Streams<'a> {
    /// Source of `--spec -`.
    pub stdin: &'a mut dyn Read,
    /// Receives the result line.
    pub stdout: &'a mut dyn Write,
    /// Receives reasons and `--verbose` timings.
    pub stderr: &'a mut dyn Write,
}

fn write_json(output: &mut dyn Write, value: &Value) -> io::Result<()> {
    let mut line = json::bytes(value);
    line.push(b'\n');
    output.write_all(&line)
}

fn read_spec(source: &SpecSource, stdin: &mut dyn Read) -> Result<Vec<u8>, SeedError> {
    let mut bytes = Vec::new();
    let (read, origin) = match source {
        SpecSource::Stdin => (stdin.read_to_end(&mut bytes), "standard input".to_owned()),
        SpecSource::File(path) => (
            std::fs::File::open(path).and_then(|mut file| file.read_to_end(&mut bytes)),
            format!("`{}`", path.display()),
        ),
    };
    read.map(|_| bytes)
        .map_err(|error| SeedError::new(SPEC_UNREADABLE, format!("cannot read {origin}: {error}")))
}

fn execute(args: Vec<OsString>, streams: &mut Streams<'_>) -> Result<(), SeedError> {
    match parse_args(args)? {
        Invocation::Help => streams.stdout.write_all(HELP.as_bytes())?,
        Invocation::PrintSchema => streams.stdout.write_all(SCHEMA.as_bytes())?,
        Invocation::PrintExample(index) => {
            let schema: Value = serde_json::from_str(SCHEMA)
                .map_err(|error| SeedError::new("INVALID_DATA", error.to_string()))?;
            let example = schema["examples"]
                .get(index)
                .ok_or_else(|| usage(format!("there is no example {index}")))?;
            write_json(streams.stdout, example)?;
        }
        Invocation::Seed {
            user_data,
            spec,
            verbose,
        } => {
            let spec = Spec::parse(&read_spec(&spec, streams.stdin)?)?;
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(|error| {
                    SeedError::new("IO", format!("cannot start the async runtime: {error}"))
                })?;
            let report = runtime.block_on(seed_profile(&spec, &user_data, now_ms()))?;
            if verbose {
                for (label, elapsed) in &report.timings {
                    writeln!(
                        streams.stderr,
                        "seed-profile: {label}: {:.1} ms",
                        elapsed.as_secs_f64() * 1000.0
                    )?;
                }
            }
            write_json(streams.stdout, &report.to_json())?;
        }
    }
    Ok(())
}

/// Runs the program and returns its exit code: 0 on success, 1 on failure, 2 for a
/// malformed command line.
pub fn run<I: IntoIterator<Item = OsString>>(args: I, mut streams: Streams<'_>) -> u8 {
    match execute(args.into_iter().collect(), &mut streams) {
        Ok(()) => 0,
        Err(error) => {
            let mut line = Map::new();
            line.insert("ok".into(), false.into());
            line.insert("error".into(), error.code.clone().into());
            // A closed pipe must not mask the exit code.
            let _ = write_json(streams.stdout, &Value::Object(line));
            let _ = writeln!(streams.stderr, "seed-profile: {error}");
            if error.code == USAGE {
                let _ = writeln!(streams.stderr, "run `seed-profile --help` for usage");
                2
            } else {
                1
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(args: &[&str]) -> Result<Invocation, SeedError> {
        parse_args(args.iter().map(OsString::from))
    }

    #[test]
    fn parses_the_documented_forms() {
        assert_eq!(
            parse(&["--user-data", "/tmp/u", "--spec", "s.json", "--verbose"]).unwrap(),
            Invocation::Seed {
                user_data: "/tmp/u".into(),
                spec: SpecSource::File("s.json".into()),
                verbose: true
            }
        );
        assert_eq!(
            parse(&["--spec=-", "--user-data=/tmp/u"]).unwrap(),
            Invocation::Seed {
                user_data: "/tmp/u".into(),
                spec: SpecSource::Stdin,
                verbose: false
            }
        );
        assert_eq!(parse(&["--print-schema"]).unwrap(), Invocation::PrintSchema);
        assert_eq!(
            parse(&["--print-example", "2"]).unwrap(),
            Invocation::PrintExample(2)
        );
        assert_eq!(parse(&["-h"]).unwrap(), Invocation::Help);
        assert_eq!(parse(&["--help", "--bogus"]).unwrap_err().code, USAGE);
    }

    #[test]
    fn malformed_command_lines_are_usage_errors() {
        for (args, expected) in [
            (&[][..], "`--user-data` is required"),
            (&["--user-data", "u"][..], "`--spec` is required"),
            (&["--spec", "-"][..], "`--user-data` is required"),
            (&["--user-data"][..], "needs a value"),
            (&["--user-data", "--spec", "-"][..], "needs a value"),
            (&["--user-data", "a", "--user-data", "b"][..], "given twice"),
            (&["--user-data=a", "--spec=-", "--spec=x"][..], "given twice"),
            (&["--verbose=1"][..], "takes no value"),
            (&["--colour"][..], "unknown option `--colour`"),
            (&["positional"][..], "unexpected argument `positional`"),
            (&["--print-schema", "--verbose"][..], "cannot be combined"),
            (&["--print-schema", "--spec", "-"][..], "cannot be combined"),
            (&["--print-example", "x"][..], "needs a number"),
            (&["--print-example"][..], "needs a value"),
            (&["--print-example", "1", "--verbose"][..], "cannot be combined"),
            (&["--print-example", "1", "--print-schema"][..], "cannot be combined"),
        ] {
            let error = parse(args).unwrap_err();
            assert_eq!(error.code, USAGE, "{args:?}");
            assert!(error.message.contains(expected), "{args:?}: {error}");
        }
    }
}
