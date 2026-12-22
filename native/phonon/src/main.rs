//! One model per process. Only the parent supplies requests, through private pipes.
use ptts::checkpoint::{Checkpoint, ResolveOptions};
use ptts::preprocess::Normalize;
use ptts::synth::{DeviceKind, Quant, SpeechOptions};
use std::io::{self, BufRead, Write};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args().skip(1);
    let model = args.next().ok_or("missing model")?;
    let lang = args
        .next()
        .ok_or("missing language")?
        .parse::<Normalize>()?;
    let voice = args.next().unwrap_or_default();
    let delta = args.next().unwrap_or_default();
    let checkpoint = Checkpoint::locate(
        &model,
        ResolveOptions {
            quant: Quant::Q80,
            weights: None,
        },
    )?;
    let mut builder = checkpoint
        .builder(lang)
        .device(DeviceKind::Cpu)
        .temperature(0.3)
        .seed(4242424242424242);
    if !delta.is_empty() {
        builder = builder.condition("duration_delta", delta);
    }
    let mut options = SpeechOptions::default();
    if !voice.is_empty() {
        builder = builder.add_voice("selected", voice);
        options = options.voice("selected");
    }
    let mut tts = builder.build()?;
    checkpoint.register_voices(&mut tts);
    // Initialize lazy inference kernels before the first real utterance.
    let _ = tts.stream_with("a", &options)?.next().transpose()?;
    let mut out = io::stdout().lock();
    writeln!(out, "ready")?;
    out.flush()?;
    for line in io::stdin().lock().lines() {
        let (text, output): (String, String) = serde_json::from_str(&line?)?;
        let stream = tts.stream_with(&text, &options)?;
        let rate = stream.sample_rate();
        let mut pcm = Vec::new();
        for chunk in stream {
            pcm.extend_from_slice(&chunk?);
        }
        ptts::wav::write_wav_file(output, &pcm, rate)?;
        writeln!(out, "done")?;
        out.flush()?;
    }
    Ok(())
}
