use std::sync::{
    atomic::{AtomicBool, AtomicU32, Ordering},
    Arc, Mutex,
};
use std::thread::JoinHandle;
#[cfg(windows)]
use std::thread;
#[cfg(windows)]
use std::time::{Duration, Instant};

#[cfg(windows)]
use wasapi::{initialize_mta, BufferInfo, DeviceEnumerator, Direction, SampleType, StreamMode, WaveFormat};

pub struct RawCapture {
    pub sample_rate: u32,
    pub samples: Vec<f32>,
}

pub struct WasapiCaptureController {
    running: Arc<AtomicBool>,
    paused: Arc<AtomicBool>,
    peak_dbfs_bits: Arc<AtomicU32>,
    buffer: Arc<Mutex<Vec<f32>>>,
    sample_rate: Arc<AtomicU32>,
    worker: Option<JoinHandle<()>>,
}

impl WasapiCaptureController {
    pub fn new() -> Self {
        Self {
            running: Arc::new(AtomicBool::new(false)),
            paused: Arc::new(AtomicBool::new(false)),
            peak_dbfs_bits: Arc::new(AtomicU32::new((-90.0_f32).to_bits())),
            buffer: Arc::new(Mutex::new(Vec::with_capacity(48000 * 30))),
            sample_rate: Arc::new(AtomicU32::new(48000)),
            worker: None,
        }
    }

    pub fn poll_level_dbfs(&self) -> f32 {
        f32::from_bits(self.peak_dbfs_bits.load(Ordering::Relaxed))
    }

    pub fn set_paused(&self, is_paused: bool) {
        self.paused.store(is_paused, Ordering::SeqCst);
    }

    #[cfg(windows)]
    pub fn start(&mut self, loopback: bool) -> Result<(), String> {
        self.stop_internal();
        self.buffer.lock().unwrap().clear();
        self.running.store(true, Ordering::SeqCst);
        self.paused.store(false, Ordering::SeqCst);

        let running = self.running.clone();
        let paused = self.paused.clone();
        let peak_bits = self.peak_dbfs_bits.clone();
        let buffer = self.buffer.clone();
        let sr_out = self.sample_rate.clone();

        let handle = thread::spawn(move || {
            let _ = initialize_mta();
            let enumerator = DeviceEnumerator::new().expect("WASAPI DeviceEnumerator failed");
            // Critical: Loopback opens the eRender endpoint with AUDCLNT_STREAMFLAGS_LOOPBACK
            let direction = if loopback {
                Direction::Render
            } else {
                Direction::Capture
            };
            let device = enumerator
                .get_default_device(direction)
                .expect("No default WASAPI audio device");
            let mut audio_client = device
                .get_iaudioclient()
                .expect("Failed to open IAudioClient");

            let mix_format = audio_client.get_mixformat().expect("get_mixformat failed");
            let sr = mix_format.get_samplespersec();
            let channels = mix_format.get_nchannels() as usize;
            sr_out.store(sr, Ordering::SeqCst);

            let desired_format =
                WaveFormat::new(32, 32, SampleType::Float, sr as usize, channels, None);
            let mode = StreamMode::EventsShared {
                autoconvert: true,
                buffer_duration_hns: 200_000, // 20 ms
            };
            audio_client
                // Opening a Render endpoint with Direction::Capture makes wasapi-rs
                // set AUDCLNT_STREAMFLAGS_LOOPBACK.
                .initialize_client(&desired_format, Direction::Capture, mode, None)
                .expect("WASAPI initialize_client failed");

            let event_handle = audio_client.set_get_eventhandle().expect("event handle");
            let capture_client = audio_client
                .get_audiocaptureclient()
                .expect("IAudioCaptureClient failed");
            audio_client.start_stream().expect("start_stream failed");

            // Track monotonic time of last written audio sample so digital silence
            // (where Windows stops firing loopback packets) is zero-padded sample-accurately.
            let mut last_packet_end = Instant::now();
            let mut raw_bytes = Vec::<u8>::with_capacity(sr as usize * channels * 4 / 10);
            // Reused per packet instead of allocating on every wake-up.
            let mut chunk = Vec::<u8>::new();
            let mut mono = Vec::<f32>::with_capacity(sr as usize / 10);

            while running.load(Ordering::SeqCst) {
                let wait_res = event_handle.wait_for_event(25);
                let now = Instant::now();
                let is_paused = paused.load(Ordering::SeqCst);

                let available = capture_client.get_next_packet_size().unwrap_or(Some(0)).unwrap_or(0);

                if available == 0 || wait_res.is_err() {
                    // Windows stopped delivering loopback callbacks during silence:
                    // synthesize timestamped zero-padded silence frames so gaps stay exact.
                    let elapsed = now.duration_since(last_packet_end);
                    if elapsed >= Duration::from_millis(15) {
                        let gap_frames = (elapsed.as_secs_f64() * sr as f64).floor() as usize;
                        if gap_frames > 0 && !is_paused {
                            let mut guard = buffer.lock().unwrap();
                            let len = guard.len();
                            guard.resize(len + gap_frames, 0.0);
                            peak_bits.store((-90.0_f32).to_bits(), Ordering::Relaxed);
                        }
                        last_packet_end += Duration::from_secs_f64(gap_frames as f64 / sr as f64);
                    }
                    continue;
                }

                raw_bytes.clear();
                let mut frames_read = 0usize;
                while let Ok(Some(next)) = capture_client.get_next_packet_size() {
                    if next == 0 {
                        break;
                    }
                    chunk.resize(next as usize * channels * 4, 0);
                    let (read_n, _flags) = capture_client
                        .read_from_device(&mut chunk)
                        .unwrap_or((0, BufferInfo::none()));
                    if read_n > 0 {
                        raw_bytes.extend_from_slice(&chunk[..read_n as usize * channels * 4]);
                        frames_read += read_n as usize;
                    }
                }

                if frames_read > 0 {
                    let packet_dur = Duration::from_secs_f64(frames_read as f64 / sr as f64);
                    let elapsed = now.duration_since(last_packet_end);
                    if elapsed > packet_dur + Duration::from_millis(12) && !is_paused {
                        let missing = ((elapsed - packet_dur).as_secs_f64() * sr as f64).round() as usize;
                        if missing > 0 {
                            let mut guard = buffer.lock().unwrap();
                            let len = guard.len();
                            guard.resize(len + missing, 0.0);
                        }
                    }
                    last_packet_end = now;

                    if !is_paused {
                        mono.clear();
                        let mut peak = 0.0_f32;
                        for f in 0..frames_read {
                            let mut sum = 0.0_f32;
                            for c in 0..channels {
                                let off = (f * channels + c) * 4;
                                let val = f32::from_le_bytes(
                                    raw_bytes[off..off + 4].try_into().unwrap(),
                                );
                                sum += val;
                            }
                            let m = sum / channels as f32;
                            peak = peak.max(m.abs());
                            mono.push(m);
                        }
                        let dbfs = if peak > 1e-6 { 20.0 * peak.log10() } else { -90.0 };
                        peak_bits.store(dbfs.to_bits(), Ordering::Relaxed);
                        buffer.lock().unwrap().extend_from_slice(&mono);
                    }
                }
            }
            let _ = audio_client.stop_stream();
        });

        self.worker = Some(handle);
        Ok(())
    }

    #[cfg(not(windows))]
    pub fn start(&mut self, _loopback: bool) -> Result<(), String> {
        Err("WASAPI capture is only available on Windows 11".to_string())
    }

    pub fn stop(&mut self) -> RawCapture {
        self.stop_internal();
        let sr = self.sample_rate.load(Ordering::SeqCst);
        let samples = std::mem::take(&mut *self.buffer.lock().unwrap());
        RawCapture {
            sample_rate: sr,
            samples,
        }
    }

    fn stop_internal(&mut self) {
        self.running.store(false, Ordering::SeqCst);
        if let Some(h) = self.worker.take() {
            let _ = h.join();
        }
    }
}
