//! The worker: reads one shell command per line (a JSON string) and answers
//! each with one line, what the command was doing.
//!
//!   sessionly-activity <folder>
//!
//! The folder holds the model (`model.onnx`), its tokenizer
//! (`tokenizer.json`), the policy (`policy.json`) and the ONNX Runtime
//! library, unless SESSIONLY_ONNXRUNTIME names that somewhere else. Once all
//! of it is loaded the worker says which model it is, on a line of its own.
//! A command is text to it and nothing else: it is never run.

use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};

use anyhow::{anyhow, bail, ensure, Context, Result};
use ort::{session::Session, value::Tensor};
use serde_json::json;
use sessionly_activity::{Answer, Policy};
use tokenizers::{Tokenizer, TruncationParams};

/// A command read in more pieces than this is left without an answer. Each
/// piece takes as long as a whole command of its own (about half a second),
/// and the model was never tried on a command of more: of 1,000 test
/// commands, 41 took more than one piece and none more than four.
const MOST_PIECES: usize = 4;

/// A command longer than this is more than `MOST_PIECES` however it is
/// read (four pieces hold about 1,850 tokens of a few bytes each), and is left
/// without an answer before it is read at all: a heredoc of megabytes would
/// take seconds, and hundreds of megabytes, to read only to be left.
const MOST_BYTES: usize = 64 * 1024;

/// What the ONNX Runtime library is called on this system.
const LIBRARY: &str = if cfg!(target_os = "macos") {
    "libonnxruntime.dylib"
} else if cfg!(windows) {
    "onnxruntime.dll"
} else {
    "libonnxruntime.so"
};

struct Worker {
    policy: Policy,
    groups: Vec<Vec<usize>>,
    tokenizer: Tokenizer,
    session: Session,
}

impl Worker {
    fn load(dir: &Path) -> Result<Worker> {
        let read = |name: &str| {
            std::fs::read(dir.join(name)).with_context(|| format!("{name} could not be read"))
        };
        let policy: Policy =
            serde_json::from_slice(&read("policy.json")?).context("policy.json is not a policy")?;
        let groups = policy
            .groups()
            .map_err(|problem| anyhow!("policy.json: {problem}"))?;
        let mut tokenizer = Tokenizer::from_bytes(read("tokenizer.json")?)
            .map_err(|err| anyhow!("tokenizer.json: {err}"))?;
        tokenizer.with_padding(None);
        // Its model keeps the words it has split, up to 10,000, for as long as
        // the worker runs: the words of commands. None is kept.
        let mut model = tokenizer.get_model().clone();
        model.resize_cache(0);
        tokenizer.with_model(model);
        tokenizer
            .with_truncation(Some(TruncationParams {
                max_length: policy.window,
                stride: policy.overlap,
                ..Default::default()
            }))
            .map_err(|err| anyhow!("tokenizer.json: {err}"))?;
        // Named as whoever starts the worker reads it: one that is empty names none.
        let library = std::env::var("SESSIONLY_ONNXRUNTIME")
            .ok()
            .map(|named| named.trim().to_string())
            .filter(|named| !named.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| dir.join(LIBRARY));
        ensure!(library.is_file(), "{} is not there", library.display());
        ort::init_from(&library)
            .with_context(|| format!("{} could not be loaded", library.display()))?
            .with_telemetry(false)
            .commit();
        let plain = |err: ort::Error<_>| anyhow!("{err}");
        let session = Session::builder()?
            .with_intra_threads(2)
            .map_err(plain)?
            .with_inter_threads(1)
            .map_err(plain)?
            .commit_from_file(dir.join("model.onnx"))
            .context("model.onnx could not be loaded")?;
        Ok(Worker {
            policy,
            groups,
            tokenizer,
            session,
        })
    }

    fn answer(&mut self, command: &str) -> Result<Answer> {
        let none = Answer {
            labels: None,
            confidence: 0.0,
        };
        if command.trim().is_empty() || command.len() > MOST_BYTES {
            return Ok(none);
        }
        let read = self
            .tokenizer
            .encode(command, true)
            .map_err(|err| anyhow!("{err}"))?;
        let pieces = 1 + read.get_overflowing().len();
        if pieces > MOST_PIECES {
            return Ok(none);
        }
        let mut largest = vec![f32::MIN; self.policy.outputs.len()];
        for piece in std::iter::once(&read).chain(read.get_overflowing()) {
            let ids: Vec<i64> = piece.get_ids().iter().map(|&id| i64::from(id)).collect();
            let input = Tensor::from_array(([ids.len()], ids))?;
            let result = self.session.run(ort::inputs![input])?;
            let (_, logits) = result[0].try_extract_tensor::<f32>()?;
            ensure!(
                logits.len() == largest.len() && logits.iter().all(|v| v.is_finite()),
                "the model answered with something other than its outputs"
            );
            for (most, &logit) in largest.iter_mut().zip(logits) {
                *most = most.max(logit);
            }
        }
        Ok(self.policy.decide(&self.groups, &largest))
    }
}

fn main() -> Result<()> {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    let [dir] = args.as_slice() else {
        bail!("usage: sessionly-activity <folder with the model>");
    };
    let mut worker = Worker::load(Path::new(dir))?;
    let mut out = io::stdout().lock();
    writeln!(out, "{}", json!({ "model": worker.policy.model }))?;
    out.flush()?;
    for line in io::stdin().lock().lines() {
        let line = line?;
        let said = match serde_json::from_str::<String>(&line) {
            Ok(command) => match worker.answer(&command) {
                Ok(answer) => serde_json::to_value(answer)?,
                Err(err) => json!({ "error": format!("{err:#}") }),
            },
            Err(_) => json!({ "error": "the line is not a JSON string" }),
        };
        writeln!(out, "{said}")?;
        // Whoever asked is waiting for this line.
        out.flush()?;
    }
    Ok(())
}
