use rustfft::{num_complex::Complex, FftPlanner};
use serde::{Deserialize, Serialize};
use std::f32::consts::PI;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SegmentAnalysis {
    pub id: String,
    pub start_sec: f64,
    pub end_sec: f64,
    pub silence_before_ms: f64,
    pub is_broadband_noise: bool,
    pub noise_ratio: f64,
    pub kind: String,
    pub best_builtin_wave: String,
    pub extracted_wave_32: Vec<u8>,
    pub lfo_shape: Option<String>,
    pub lfo_lo_hz: Option<f64>,
    pub lfo_hi_hz: Option<f64>,
    pub lfo_period_sec: Option<f64>,
    pub tracks_json: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DisentangledStreamResult {
    pub background_pcm: Vec<f32>,
    pub harmonic_fg_pcm: Vec<f32>,
    pub percussive_fg_pcm: Vec<f32>,
    pub repeat_period_sec: f64,
    pub repeat_confidence: f64,
}

pub struct StftData {
    pub fft_size: usize,
    pub hop_size: usize,
    pub n_bins: usize,
    pub n_frames: usize,
    pub sample_len: usize,
    pub real: Vec<f32>,
    pub imag: Vec<f32>,
    pub mag: Vec<f32>,
}

/// Ramer-Douglas-Peucker simplification for piecewise-linear [offsetSec, hz] sweeps.
pub fn rdp_simplify(points: &[(f64, f64)], epsilon: f64) -> Vec<(f64, f64)> {
    if points.len() <= 2 {
        return points.to_vec();
    }
    let t_span = (points.last().unwrap().0 - points[0].0).max(0.02);
    let (x1, y1) = (points[0].0 / t_span, points[0].1.log2());
    let (x2, y2) = (points.last().unwrap().0 / t_span, points.last().unwrap().1.log2());
    let dx = x2 - x1;
    let dy = y2 - y1;
    let len = dx.hypot(dy);

    let mut max_dist = -1.0;
    let mut max_idx = 0;
    for (i, &(t, hz)) in points.iter().enumerate().skip(1).take(points.len() - 2) {
        let px = t / t_span;
        let py = hz.log2();
        let d = if len > 1e-9 {
            (dy * px - dx * py + x2 * y1 - y2 * x1).abs() / len
        } else {
            (px - x1).hypot(py - y1)
        };
        if d > max_dist {
            max_dist = d;
            max_idx = i;
        }
    }

    if max_dist > epsilon && max_idx > 0 {
        let mut left = rdp_simplify(&points[..=max_idx], epsilon);
        let right = rdp_simplify(&points[max_idx..], epsilon);
        left.pop();
        left.extend(right);
        left
    } else {
        vec![points[0], *points.last().unwrap()]
    }
}

/// Wiener spectral flatness in [0, 1] for broadband noise detection.
pub fn spectral_flatness(mag: &[f32], min_bin: usize, max_bin: usize) -> f64 {
    let end = max_bin.min(mag.len());
    if end <= min_bin {
        return 0.0;
    }
    let mut log_sum = 0.0_f64;
    let mut arith_sum = 0.0_f64;
    let count = (end - min_bin) as f64;
    for &m in &mag[min_bin..end] {
        let p = (m as f64) * (m as f64) + 1e-12;
        log_sum += p.ln();
        arith_sum += p;
    }
    let geo = (log_sum / count).exp();
    let arith = arith_sum / count;
    if arith <= 1e-12 {
        0.0
    } else {
        (geo / arith).clamp(0.0, 1.0)
    }
}

/// Segments continuous mono PCM into discrete sound chunks using RMS dBFS threshold.
pub fn segment_silence_onsets(
    samples: &[f32],
    sample_rate: u32,
    threshold_dbfs: f32,
    min_silence_ms: u32,
    min_segment_ms: u32,
) -> Vec<(usize, usize, f64)> {
    let frame_len = ((sample_rate as f32 * 0.01).round() as usize).max(128);
    let thresh_amp = 10.0_f32.powf(threshold_dbfs / 20.0);
    let min_sil_frames = (min_silence_ms / 10).max(1) as usize;
    let min_seg_frames = (min_segment_ms / 10).max(1) as usize;
    let n_frames = samples.len() / frame_len;
    if n_frames == 0 {
        return vec![];
    }

    let mut active = vec![false; n_frames];
    for (f, flag) in active.iter_mut().enumerate() {
        let slice = &samples[f * frame_len..(f + 1) * frame_len];
        let rms = (slice.iter().map(|s| s * s).sum::<f32>() / frame_len as f32).sqrt();
        *flag = rms >= thresh_amp;
    }

    // Bridge short dips < min_sil_frames
    let mut i = 0;
    while i < n_frames {
        if !active[i] {
            let mut j = i;
            while j < n_frames && !active[j] {
                j += 1;
            }
            if i > 0 && j < n_frames && j - i < min_sil_frames {
                for flag in &mut active[i..j] {
                    *flag = true;
                }
            }
            i = j;
        } else {
            i += 1;
        }
    }

    let mut out = Vec::new();
    let mut prev_end = 0usize;
    let mut f = 0;
    while f < n_frames {
        if active[f] {
            let mut end_f = f;
            while end_f < n_frames && active[end_f] {
                end_f += 1;
            }
            if end_f - f >= min_seg_frames {
                let start_s = (f * frame_len).saturating_sub((sample_rate as usize) / 125);
                let end_s = ((end_f * frame_len) + (sample_rate as usize) / 125).min(samples.len());
                let gap_ms = (start_s.saturating_sub(prev_end) as f64 / sample_rate as f64) * 1000.0;
                out.push((start_s, end_s, gap_ms));
                prev_end = end_s;
            }
            f = end_f;
        } else {
            f += 1;
        }
    }
    out
}

/// Computes Hann-windowed magnitude spectrum via rustfft.
pub fn compute_mag_spectrum(frame: &[f32], fft_size: usize) -> Vec<f32> {
    let mut planner = FftPlanner::<f32>::new();
    let fft = planner.plan_fft_forward(fft_size);
    let mut buf: Vec<Complex<f32>> = (0..fft_size)
        .map(|i| {
            let x = if i < frame.len() { frame[i] } else { 0.0 };
            let w = 0.5 * (1.0 - (2.0 * PI * i as f32 / (fft_size - 1) as f32).cos());
            Complex::new(x * w, 0.0)
        })
        .collect();
    fft.process(&mut buf);
    buf.iter()
        .take(fft_size / 2)
        .map(|c| c.norm() * 2.0 / fft_size as f32)
        .collect()
}

fn hann_window(fft_size: usize) -> Vec<f32> {
    (0..fft_size)
        .map(|i| 0.5 * (1.0 - (2.0 * PI * i as f32 / (fft_size - 1) as f32).cos()))
        .collect()
}

/// Computes STFT with 50%+ Hann overlap for phase-preserving WOLA reconstruction.
pub fn compute_stft(samples: &[f32], fft_size: usize, hop_size: usize) -> StftData {
    let n_bins = fft_size / 2 + 1;
    let n_frames = if samples.len() <= fft_size {
        1
    } else {
        (samples.len() - fft_size) / hop_size + 1
    };
    let win = hann_window(fft_size);
    let mut planner = FftPlanner::<f32>::new();
    let fft = planner.plan_fft_forward(fft_size);

    let total_bins = n_frames * n_bins;
    let mut real = vec![0.0_f32; total_bins];
    let mut imag = vec![0.0_f32; total_bins];
    let mut mag = vec![0.0_f32; total_bins];
    let mut buf = vec![Complex::new(0.0_f32, 0.0_f32); fft_size];

    for f in 0..n_frames {
        let offset = f * hop_size;
        for i in 0..fft_size {
            let s = if offset + i < samples.len() {
                samples[offset + i]
            } else {
                0.0
            };
            buf[i] = Complex::new(s * win[i], 0.0);
        }
        fft.process(&mut buf);
        let base = f * n_bins;
        for k in 0..n_bins {
            let c = buf[k];
            real[base + k] = c.re;
            imag[base + k] = c.im;
            mag[base + k] = c.norm();
        }
    }

    StftData {
        fft_size,
        hop_size,
        n_bins,
        n_frames,
        sample_len: samples.len(),
        real,
        imag,
        mag,
    }
}

/// Reconstructs mono PCM by applying a time-frequency soft Wiener mask via Hann COLA WOLA.
pub fn reconstruct_masked_stft(stft: &StftData, mask: &[f32]) -> Vec<f32> {
    let fft_size = stft.fft_size;
    let hop_size = stft.hop_size;
    let n_bins = stft.n_bins;
    let win = hann_window(fft_size);
    let mut planner = FftPlanner::<f32>::new();
    let ifft = planner.plan_fft_inverse(fft_size);
    let inv_n = 1.0 / fft_size as f32;

    let mut out = vec![0.0_f32; stft.sample_len];
    let mut w_norm = vec![0.0_f32; stft.sample_len];
    let mut buf = vec![Complex::new(0.0_f32, 0.0_f32); fft_size];

    for f in 0..stft.n_frames {
        let base = f * n_bins;
        buf[0] = Complex::new(stft.real[base] * mask[base], 0.0);
        let nyq = n_bins - 1;
        buf[nyq] = Complex::new(stft.real[base + nyq] * mask[base + nyq], 0.0);
        for k in 1..nyq {
            let w = mask[base + k];
            let re = stft.real[base + k] * w;
            let im = stft.imag[base + k] * w;
            buf[k] = Complex::new(re, im);
            buf[fft_size - k] = Complex::new(re, -im);
        }

        ifft.process(&mut buf);
        let offset = f * hop_size;
        for i in 0..fft_size {
            let idx = offset + i;
            if idx >= stft.sample_len {
                break;
            }
            let win_val = win[i];
            out[idx] += buf[i].re * inv_n * win_val;
            w_norm[idx] += win_val * win_val;
        }
    }

    for i in 0..stft.sample_len {
        if w_norm[i] > 1e-6 {
            out[i] /= w_norm[i];
        }
    }
    out
}

fn median_in_place(buf: &mut [f32]) -> f32 {
    if buf.is_empty() {
        return 0.0;
    }
    buf.sort_unstable_by(|a, b| a.total_cmp(b));
    let mid = buf.len() / 2;
    if buf.len() % 2 == 1 {
        buf[mid]
    } else {
        0.5 * (buf[mid - 1] + buf[mid])
    }
}

/// Stage 1 — REPET: Detects background repetition period and strips repeating loop from foreground.
pub fn repet_separate(
    stft: &StftData,
    sample_rate: u32,
) -> Option<(Vec<f32>, Vec<f32>, f64, f64)> {
    let sec_per_frame = stft.hop_size as f64 / sample_rate as f64;
    let min_lag = ((0.14 / sec_per_frame).round() as usize).max(4);
    let max_lag = ((1.8 / sec_per_frame).round() as usize).min(stft.n_frames / 2);
    if max_lag <= min_lag + 2 || stft.n_frames < 16 {
        return None;
    }

    let hz_per_bin = sample_rate as f64 / stft.fft_size as f64;
    let min_bin = (80.0 / hz_per_bin).floor().max(1.0) as usize;
    let max_bin = (5500.0 / hz_per_bin).ceil().min((stft.n_bins - 1) as f64) as usize;
    let used_bins = max_bin.saturating_sub(min_bin) + 1;
    if used_bins == 0 {
        return None;
    }

    let mut feats = vec![0.0_f32; stft.n_frames * used_bins];
    let mut norms = vec![0.0_f32; stft.n_frames];
    for f in 0..stft.n_frames {
        let m_base = f * stft.n_bins;
        let f_base = f * used_bins;
        let mut sq = 0.0_f32;
        for b in 0..used_bins {
            let v = (1.0 + stft.mag[m_base + min_bin + b] * 8.0).ln();
            feats[f_base + b] = v;
            sq += v * v;
        }
        norms[f] = sq.sqrt().max(1e-6);
    }

    let frame_stride = if stft.n_frames > 1200 {
        3
    } else if stft.n_frames > 500 {
        2
    } else {
        1
    };
    let lag_step = if max_lag - min_lag > 180 { 2 } else { 1 };

    let eval_lag = |lag: usize| -> f64 {
        let mut acc = 0.0_f64;
        let mut cnt = 0usize;
        let limit = stft.n_frames.saturating_sub(lag);
        let mut f = 0usize;
        while f < limit {
            let a = f * used_bins;
            let b = (f + lag) * used_bins;
            let mut dot = 0.0_f32;
            for k in 0..used_bins {
                dot += feats[a + k] * feats[b + k];
            }
            acc += (dot / (norms[f] * norms[f + lag])) as f64;
            cnt += 1;
            f += frame_stride;
        }
        if cnt > 0 {
            acc / cnt as f64
        } else {
            0.0
        }
    };

    let mut beat_spec = vec![0.0_f64; max_lag + 1];
    let mut sum_sim = 0.0_f64;
    let mut sim_count = 0usize;
    let mut lag = min_lag;
    while lag <= max_lag {
        let score = eval_lag(lag);
        beat_spec[lag] = score;
        sum_sim += score;
        sim_count += 1;
        lag += lag_step;
    }
    if lag_step > 1 {
        let mut l = min_lag + 1;
        while l < max_lag {
            beat_spec[l] = 0.5 * (beat_spec[l - 1] + beat_spec[(l + 1).min(max_lag)]);
            l += 2;
        }
    }

    let mut best_lag = min_lag;
    let mut best_sim = -1.0_f64;
    for l in (min_lag + 1)..max_lag {
        if beat_spec[l] >= beat_spec[l - 1] && beat_spec[l] >= beat_spec[l + 1] && beat_spec[l] > best_sim
        {
            best_sim = beat_spec[l];
            best_lag = l;
        }
    }
    if best_sim < 0.0 {
        best_sim = beat_spec[min_lag];
    }

    if lag_step > 1 || frame_stride > 1 {
        let lo = best_lag.saturating_sub(2).max(min_lag);
        let hi = (best_lag + 2).min(max_lag);
        let mut refined_lag = best_lag;
        let mut refined_score = -1.0_f64;
        for l in lo..=hi {
            let s = eval_lag(l);
            beat_spec[l] = s;
            if s > refined_score {
                refined_score = s;
                refined_lag = l;
            }
        }
        best_lag = refined_lag;
        best_sim = refined_score;
    }

    let half_lag = ((best_lag as f64) * 0.5).round() as usize;
    if half_lag >= min_lag && beat_spec[half_lag] > best_sim * 0.93 {
        best_lag = half_lag;
        best_sim = beat_spec[half_lag];
    }

    let avg_sim = if sim_count > 0 {
        sum_sim / sim_count as f64
    } else {
        0.0
    };
    let confidence = (best_sim - avg_sim).max(0.0);
    if best_sim < 0.68 || confidence < 0.045 {
        return None;
    }

    let total_bins = stft.n_frames * stft.n_bins;
    let mut bg_mask = vec![0.0_f32; total_bins];
    let mut fg_mask = vec![1.0_f32; total_bins];
    let mut scratch = Vec::with_capacity((stft.n_frames / best_lag) + 2);

    for pos in 0..best_lag {
        for b in 0..stft.n_bins {
            scratch.clear();
            let mut f = pos;
            while f < stft.n_frames {
                scratch.push(stft.mag[f * stft.n_bins + b]);
                f += best_lag;
            }
            let bg_med = median_in_place(&mut scratch);
            let bg_cap = bg_med * 1.08;
            f = pos;
            while f < stft.n_frames {
                let idx = f * stft.n_bins + b;
                let v = stft.mag[idx];
                let bg = bg_cap.min(v);
                let fg = (v - bg).max(0.0);
                let bg2 = bg * bg;
                let fg2 = fg * fg;
                let denom = bg2 + fg2 + 1e-12;
                bg_mask[idx] = bg2 / denom;
                fg_mask[idx] = fg2 / denom;
                f += best_lag;
            }
        }
    }

    let period_sec = (best_lag * stft.hop_size) as f64 / sample_rate as f64;
    Some((bg_mask, fg_mask, period_sec, confidence))
}

/// Stage 2 — HPSS: Splits foreground STFT magnitudes into harmonic melodies and percussive bursts.
pub fn hpss_separate(
    stft: &StftData,
    fg_mask: Option<&[f32]>,
    time_kernel: usize,
    freq_kernel: usize,
) -> (Vec<f32>, Vec<f32>) {
    let t_rad = time_kernel / 2;
    let f_rad = freq_kernel / 2;
    let total_bins = stft.n_frames * stft.n_bins;
    let mut harm_mask = vec![0.0_f32; total_bins];
    let mut perc_mask = vec![0.0_f32; total_bins];

    let mut t_buf = Vec::with_capacity(time_kernel);
    let mut f_buf = Vec::with_capacity(freq_kernel);

    for f in 0..stft.n_frames {
        let base = f * stft.n_bins;
        for b in 0..stft.n_bins {
            t_buf.clear();
            let t_start = f.saturating_sub(t_rad);
            let t_end = (f + t_rad + 1).min(stft.n_frames);
            for tf in t_start..t_end {
                let idx = tf * stft.n_bins + b;
                let g = fg_mask.map_or(1.0, |m| m[idx]);
                t_buf.push(stft.mag[idx] * g);
            }
            let h_val = median_in_place(&mut t_buf);

            f_buf.clear();
            let b_start = b.saturating_sub(f_rad);
            let b_end = (b + f_rad + 1).min(stft.n_bins);
            for fb in b_start..b_end {
                let idx = base + fb;
                let g = fg_mask.map_or(1.0, |m| m[idx]);
                f_buf.push(stft.mag[idx] * g);
            }
            let p_val = median_in_place(&mut f_buf);

            let h2 = h_val * h_val;
            let p2 = p_val * p_val;
            let denom = h2 + p2 + 1e-12;
            let outer = fg_mask.map_or(1.0, |m| m[base + b]);
            harm_mask[base + b] = outer * (h2 / denom);
            perc_mask[base + b] = outer * (p2 / denom);
        }
    }

    (harm_mask, perc_mask)
}

/// Full 3-stage REPET + HPSS signal separation for overlapping gameplay recordings.
pub fn disentangle_repet_hpss(samples: &[f32], sample_rate: u32) -> DisentangledStreamResult {
    let stft = compute_stft(samples, 1024, 256);
    if let Some((bg_mask, fg_mask, period_sec, confidence)) = repet_separate(&stft, sample_rate) {
        let background_pcm = reconstruct_masked_stft(&stft, &bg_mask);
        let (harm_mask, perc_mask) = hpss_separate(&stft, Some(&fg_mask), 13, 15);
        let harmonic_fg_pcm = reconstruct_masked_stft(&stft, &harm_mask);
        let percussive_fg_pcm = reconstruct_masked_stft(&stft, &perc_mask);
        DisentangledStreamResult {
            background_pcm,
            harmonic_fg_pcm,
            percussive_fg_pcm,
            repeat_period_sec: period_sec,
            repeat_confidence: confidence,
        }
    } else {
        let (harm_mask, perc_mask) = hpss_separate(&stft, None, 13, 15);
        DisentangledStreamResult {
            background_pcm: vec![],
            harmonic_fg_pcm: reconstruct_masked_stft(&stft, &harm_mask),
            percussive_fg_pcm: reconstruct_masked_stft(&stft, &perc_mask),
            repeat_period_sec: 0.0,
            repeat_confidence: 0.0,
        }
    }
}
