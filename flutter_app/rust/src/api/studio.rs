//! Public API exposed to Dart through flutter_rust_bridge.
//! Everything `pub` in this module is picked up by `flutter_rust_bridge_codegen generate`.

use crate::dsp_analyzer;
use crate::wasapi_capture::WasapiCaptureController;
use hound::{SampleFormat, WavSpec, WavWriter};
use std::fs::File;
use std::io::BufWriter;
use std::num::NonZeroU32;
use std::sync::{Mutex, OnceLock};
use vorbis_rs::VorbisEncoderBuilder;

/// Mono PCM captured by WASAPI, returned when a capture is stopped.
pub struct CaptureSession {
    pub sample_rate: u32,
    pub samples: Vec<f32>,
}

/// REPET + HPSS separation output.
pub struct DisentangledStreamResult {
    pub background_pcm: Vec<f32>,
    pub harmonic_fg_pcm: Vec<f32>,
    pub percussive_fg_pcm: Vec<f32>,
    pub repeat_period_sec: f64,
    pub repeat_confidence: f64,
}

#[flutter_rust_bridge::frb(init)]
pub fn init_app() {
    flutter_rust_bridge::setup_default_user_utils();
}


static CAPTURE: OnceLock<Mutex<WasapiCaptureController>> = OnceLock::new();

fn controller() -> &'static Mutex<WasapiCaptureController> {
    CAPTURE.get_or_init(|| Mutex::new(WasapiCaptureController::new()))
}

pub fn start_wasapi_capture(loopback: bool) -> Result<(), String> {
    controller().lock().unwrap().start(loopback)
}

pub fn set_capture_paused(paused: bool) {
    controller().lock().unwrap().set_paused(paused);
}

pub fn poll_capture_level_dbfs() -> f32 {
    controller().lock().unwrap().poll_level_dbfs()
}

pub fn stop_wasapi_capture() -> CaptureSession {
    let s = controller().lock().unwrap().stop();
    CaptureSession {
        sample_rate: s.sample_rate,
        samples: s.samples,
    }
}

pub fn export_wav_16bit_pcm(path: String, samples: Vec<f32>, sample_rate: u32) -> Result<(), String> {
    let spec = WavSpec {
        channels: 1,
        sample_rate,
        bits_per_sample: 16,
        sample_format: SampleFormat::Int,
    };
    let mut writer = WavWriter::create(path, spec).map_err(|e| e.to_string())?;
    for s in samples {
        let clamped = s.clamp(-1.0, 1.0);
        let q = if clamped < 0.0 {
            (clamped * 32768.0) as i16
        } else {
            (clamped * 32767.0) as i16
        };
        writer.write_sample(q).map_err(|e| e.to_string())?;
    }
    writer.finalize().map_err(|e| e.to_string())
}

pub fn export_ogg_vorbis(path: String, samples: Vec<f32>, sample_rate: u32) -> Result<(), String> {
    let file = BufWriter::new(File::create(path).map_err(|e| e.to_string())?);
    let sr = NonZeroU32::new(sample_rate).ok_or("Invalid sample rate")?;
    let channels = std::num::NonZeroU8::new(1).unwrap();
    let mut encoder = VorbisEncoderBuilder::new(sr, channels, file)
        .map_err(|e| e.to_string())?
        .build()
        .map_err(|e| e.to_string())?;
    encoder
        .encode_audio_block(&[samples])
        .map_err(|e| e.to_string())?;
    encoder.finish().map(|_| ()).map_err(|e| e.to_string())
}

pub fn disentangle_capture_repet_hpss(
    samples: Vec<f32>,
    sample_rate: u32,
) -> DisentangledStreamResult {
    let r = dsp_analyzer::disentangle_repet_hpss(&samples, sample_rate);
    DisentangledStreamResult {
        background_pcm: r.background_pcm,
        harmonic_fg_pcm: r.harmonic_fg_pcm,
        percussive_fg_pcm: r.percussive_fg_pcm,
        repeat_period_sec: r.repeat_period_sec,
        repeat_confidence: r.repeat_confidence,
    }
}

