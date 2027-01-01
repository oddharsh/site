// pixels.rs — the I/O half of a resample: decode to linear light, encode back.
//
// Extracted because `square` and `resize` are the same operation wearing
// different geometry, and the part that is easy to get wrong is shared: which
// colour type survives, which TRANSFER CURVE the bytes are encoded with, and
// whether the average is taken over light. Attempt 1 at the square crop
// promoted a grayscale JPEG to RGBA and the resulting byte comparison was
// meaningless, so this is the one place those decisions live.
//
// THE TRANSFER IS A PARAMETER because the corpus has two input flavours and
// they are encoded differently. Fuji sources carry sRGB. The Leica M Monochrom
// files carry Gray Gamma 2.2, a pure power law, and linearising them with the
// sRGB piecewise curve is measurably wrong: max 4 codes, mean 0.48 over all
// 2-sample averages, concentrated in the shadows a monochrome body exists for.
// The same curve is used for decode AND encode, so where no averaging happens
// values pass through exactly (round trip is exact at 8 bits, tested), and the
// shipped files keep the tone they always had under an sRGB-assuming viewer.
//
// 16-BIT SOURCES DECODE AT 16 BITS. The first version ran to_rgb8() on
// everything, which quantised a 10-bit HIF (arriving as a 16-bit TIFF) to 8
// bits BEFORE the resample. Measured cost after a 7x reduction was only ever
// 1 code, because the average recovers sub-LSB precision, but quantise-once-
// at-the-end is the principled shape and the 16-bit path costs nothing extra.
// It also fixes a real bug the 8-bit path had: a Luma16 TIFF missed the Luma8
// arm and was silently promoted to RGB.
use halflight::{g22_lut, g22_lut16, linear_to_g22, linear_to_srgb, resample, srgb_lut, srgb_lut16, Filter};
#[cfg(test)]
use halflight::{g22_to_linear, srgb_to_linear};
use image::{DynamicImage, GrayImage, ImageBuffer, ImageDecoder, ImageReader, Luma, Rgb, RgbImage};
use std::path::Path;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum TransferOption {
    /// The sRGB piecewise curve. The default, and correct for everything here
    /// except the Monochrom files.
    Srgb,
    /// Pure gamma 2.2, what the Leica M Monochrom's Gray Gamma 2.2 profile
    /// declares.
    G22,
    /// Read the curve from the file's own ICC profile. The default, and what
    /// `--transfer` omitted means. See `classify`.
    Auto,
}

/// A resolved encoding curve. A decoded frame cannot carry `Auto`.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Transfer {
    Srgb,
    G22,
}

impl TransferOption {
    fn resolve(self, icc: Option<&[u8]>) -> Transfer {
        match self {
            Self::Auto => classify(icc),
            Self::Srgb => Transfer::Srgb,
            Self::G22 => Transfer::G22,
        }
    }
}

/// Validated EXIF display transform, parsed once at the command boundary.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u8)]
pub enum Orientation {
    Upright = 1,
    MirrorHorizontal,
    Rotate180,
    MirrorVertical,
    Transpose,
    Rotate90,
    Transverse,
    Rotate270,
}

impl Orientation {
    /// Whether the upright frame's width is the stored frame's height.
    pub fn swaps_axes(self) -> bool {
        self as u8 >= 5
    }

    /// The same transform in halflight's terms. Both enums number the eight
    /// cases as EXIF does and map a stored pixel identically, which zenc-bench.ts
    /// (in git history) checked on real photos byte for byte.
    fn halflight(self) -> halflight::Orientation {
        halflight::Orientation::from_exif(self as u8).expect("Orientation admits exactly EXIF 1-8")
    }
}

impl TryFrom<u8> for Orientation {
    type Error = &'static str;
    fn try_from(value: u8) -> Result<Self, Self::Error> {
        match value {
            1 => Ok(Self::Upright),
            2 => Ok(Self::MirrorHorizontal),
            3 => Ok(Self::Rotate180),
            4 => Ok(Self::MirrorVertical),
            5 => Ok(Self::Transpose),
            6 => Ok(Self::Rotate90),
            7 => Ok(Self::Transverse),
            8 => Ok(Self::Rotate270),
            _ => Err("--orient takes an EXIF orientation, 1-8"),
        }
    }
}

/// Which curve a profile declares, decided from its TONE REPRODUCTION CURVE
/// rather than from its description string.
///
/// The shell used to answer this with `sips -g profile` and a literal match on
/// "Gray Gamma 2.2", which cost a 123ms process per photo and failed silently
/// in the direction that matters: any other spelling falls back to sRGB, and
/// sRGB on Monochrom data is wrong by up to 4 codes in the shadows a
/// monochrome body exists for.
///
/// The rule is narrow on purpose. A single-point `curv` IS a gamma, so a value
/// within a u8Fixed8 tick of 2.2 selects G22. EVERYTHING ELSE is the sRGB
/// convention: a sampled table, a parametric curve, another gamma, or no
/// profile at all. 43 of this corpus's JPEGs carry no ICC whatsoever and are
/// sRGB by the EXIF convention, so "absent" has to mean sRGB rather than
/// "unknown".
///
/// USING THE ICC's CURVE ITSELF WAS MEASURED AND DECLINED. The Monochrom
/// profile declares gamma 2.1992 rather than 2.2, and the sRGB profiles carry
/// 1024-point tables rather than the piecewise formula. Over all 65536
/// two-sample averages, honouring those exactly moves at most ONE code (414
/// pairs for the gamma, 32470 for the table). That is below the threshold
/// anything here can act on, and adopting it would re-mint every
/// content-addressed URL for a rounding unit. This reads the profile to DECIDE
/// which curve, and keeps the constants.
fn classify(icc: Option<&[u8]>) -> Transfer {
    let Some(p) = icc else { return Transfer::Srgb };
    if p.len() < 132 {
        return Transfer::Srgb;
    }
    let n = u32::from_be_bytes([p[128], p[129], p[130], p[131]]) as usize;
    for i in 0..n {
        let o = 132 + i * 12;
        if o + 12 > p.len() {
            break;
        }
        let sig = &p[o..o + 4];
        // kTRC is the gray profile's single curve; rTRC stands for the RGB set,
        // whose three curves this pipeline has never seen disagree.
        if sig == b"kTRC" || sig == b"rTRC" {
            let off = u32::from_be_bytes([p[o + 4], p[o + 5], p[o + 6], p[o + 7]]) as usize;
            if off + 14 > p.len() || &p[off..off + 4] != b"curv" {
                return Transfer::Srgb;
            }
            let count = u32::from_be_bytes([p[off + 8], p[off + 9], p[off + 10], p[off + 11]]);
            if count == 1 {
                let g = u16::from_be_bytes([p[off + 12], p[off + 13]]) as f32 / 256.0;
                return if (g - 2.2).abs() < 0.01 { Transfer::G22 } else { Transfer::Srgb };
            }
            return Transfer::Srgb;
        }
    }
    Transfer::Srgb
}

impl Transfer {
    /// Resolve the curve once and hand back the 256-entry table. The per-sample
    /// form (`srgb_to_linear(c)`) reads a `OnceLock` and matches on the curve for
    /// every sample; indexing a table taken outside the loop does neither.
    fn table8(self) -> &'static [f32; 256] {
        match self { Self::Srgb => srgb_lut(), Self::G22 => g22_lut() }
    }
    #[cfg(test)]
    fn dec8(self, c: u8) -> f32 {
        self.table8()[c as usize]
    }
    /// Resolve the source's curve once, then index halflight's exact table.
    fn table16(self) -> &'static [f32] {
        match self { Self::Srgb => srgb_lut16(), Self::G22 => g22_lut16() }
    }
    fn enc(self, l: f32) -> u8 {
        match self {
            Transfer::G22 => linear_to_g22(l),
            Transfer::Srgb => linear_to_srgb(l),
        }
    }
}

pub struct Frame {
    pub w: u32,
    pub h: u32,
    /// Linear-light samples, interleaved, 1 or 3 channels.
    pub data: Vec<f32>,
    /// One channel in, one channel out. Preserved end to end.
    pub gray: bool,
    /// The RESOLVED curve this frame was decoded with, and the one `save` will
    /// encode it back with. It rides on the frame rather than being passed to
    /// both ends separately, because passing it twice is how the first version
    /// of Auto decoded a Monochrom file as gamma 2.2 and encoded it as sRGB:
    /// `load_linear` resolved Auto locally and `save` still held Auto, whose
    /// fallthrough is sRGB. Both halves now read one field, so the mismatch
    /// cannot be written.
    pub transfer: Transfer,
}

/// An RGB CONTAINER HOLDING R=G=B EVERYWHERE IS A MONOCHROME FRAME wearing the
/// wrong coat, and reading it as one is lossless: nothing is averaged, so the
/// single channel kept here is bitwise the R channel the three-channel arm
/// would have produced. L1009920.JPG, a Monochrom frame the camera stored as
/// RGB with an sRGB profile, is channel-equal on 100.00% of its 23.6M pixels.
///
/// IT BELONGS AT THE DECODE because everything downstream reads `Frame.gray`.
/// Deciding it later meant the two tiers disagreed about one photo: `save`
/// wrote an RGB PNG, the shell asked `sips -g space`, got RGB, and picked
/// `--yuv 420` for avifenc, while the JPEG tier hit the equality scan in
/// main.rs and came out 1-channel. The shipped 600px pair carried a grayscale
/// JPG beside a yuv420p10le AVIF with two flat chroma planes.
///
/// The scan bails on the first unequal pixel, so a colour photo pays one
/// comparison.
fn channel_equal<T: Copy + PartialEq>(raw: &[T]) -> bool {
    raw.as_chunks::<3>().0.iter().all(|p| p[0] == p[1] && p[1] == p[2])
}

pub fn load_linear(path: &str, t: TransferOption) -> Result<Frame, String> {
    // `image::open` applies a default allocation ceiling that a full-resolution
    // intermediate blows straight through: sips writes a 7728x5152 HIF as a
    // 311MB 16-bit TIFF, and the decode is refused with "Memory limit exceeded"
    // rather than with anything naming a size. The ceiling is there to stop a
    // hostile file from exhausting memory, which is not the threat model for a
    // temp file this pipeline just wrote itself, so it is lifted explicitly
    // rather than raised to a number that would need revisiting per camera.
    let mut r = ImageReader::open(Path::new(path))
        .map_err(|e| format!("cannot read {path}: {e}"))?
        .with_guessed_format()
        .map_err(|e| format!("cannot read {path}: {e}"))?;
    r.no_limits();
    // The ICC has to be read from the DECODER, and the decoder has to inherit
    // the lifted ceiling: `into_decoder` carries the reader's limits, which is
    // why this is not `ImageReader::open(..).into_decoder()` on a fresh reader.
    // A 311MB TIFF is the test that keeps that honest.
    let mut dec = r.into_decoder().map_err(|e| format!("cannot decode {path}: {e}"))?;
    let icc = dec.icc_profile().ok().flatten();
    let img = DynamicImage::from_decoder(dec).map_err(|e| format!("cannot decode {path}: {e}"))?;
    from_decoded(img, icc.as_deref(), t)
}

/// One precision/channel/transfer policy for file and native-memory decoders.
pub fn from_decoded(img: DynamicImage, icc: Option<&[u8]>, t: TransferOption) -> Result<Frame, String> {
    let t = t.resolve(icc);
    let (w, h) = (img.width(), img.height());
    if w == 0 || h == 0 {
        return Err("source has a zero dimension".into());
    }
    Ok(match img {
        DynamicImage::ImageLuma8(g) => {
            let table = t.table8();
            Frame { w, h, gray: true, transfer: t,
                data: g.pixels().map(|p| table[p[0] as usize]).collect(),
            }
        },
        DynamicImage::ImageLuma16(g) => {
            let table = t.table16();
            Frame { w, h, gray: true, transfer: t,
                data: g.pixels().map(|p| table[p[0] as usize]).collect(),
            }
        },
        DynamicImage::ImageLumaA8(g) => {
            let table = t.table8();
            Frame { w, h, gray: true, transfer: t,
                data: g.pixels().map(|p| table[p[0] as usize]).collect(),
            }
        },
        DynamicImage::ImageLumaA16(g) => {
            let table = t.table16();
            Frame { w, h, gray: true, transfer: t,
                data: g.pixels().map(|p| table[p[0] as usize]).collect(),
            }
        },
        DynamicImage::ImageRgb16(_) | DynamicImage::ImageRgba16(_) => {
            let rgb = img.to_rgb16();
            let table = t.table16();
            if channel_equal(rgb.as_raw()) {
                Frame {
                    w, h, gray: true, transfer: t,
                    data: rgb.pixels().map(|p| table[p[0] as usize]).collect(),
                }
            } else {
                let mut data = Vec::with_capacity((w * h * 3) as usize);
                for p in rgb.pixels() {
                    data.push(table[p[0] as usize]);
                    data.push(table[p[1] as usize]);
                    data.push(table[p[2] as usize]);
                }
                Frame { w, h, gray: false, data, transfer: t }
            }
        }
        other => {
            let rgb = other.to_rgb8();
            let table = t.table8();
            if channel_equal(rgb.as_raw()) {
                Frame {
                    w, h, gray: true, transfer: t,
                    data: rgb.pixels().map(|p| table[p[0] as usize]).collect(),
                }
            } else {
                let mut data = Vec::with_capacity((w * h * 3) as usize);
                for p in rgb.pixels() {
                    data.push(table[p[0] as usize]);
                    data.push(table[p[1] as usize]);
                    data.push(table[p[2] as usize]);
                }
                Frame { w, h, gray: false, data, transfer: t }
            }
        }
    })
}

/// Apply an EXIF orientation (1-8) by re-indexing samples. Exact by
/// construction: a 90-degree rotation or a flip moves samples without inventing
/// any, so there is no kernel, no MCU grid, and no dimension constraint. This
/// exists because jpegtran's DCT-domain rotation is silently non-lossless when
/// the constraint edge is not iMCU-aligned: measured on a 2000x1333
/// intermediate, `-rotate 90` shifted the whole frame 5px and garbled a
/// 5-column strip, and the damage shipped in one photo's tiles.
pub fn orient(f: Frame, orientation: Orientation) -> Frame {
    if orientation == Orientation::Upright {
        return f;
    }
    let o = orientation as u8;
    let (sw, sh) = (f.w as usize, f.h as usize);
    let swapped = o >= 5;
    let (dw, dh) = if swapped { (sh, sw) } else { (sw, sh) };
    // The per-pixel version this replaced (orient_reference, kept as the tests'
    // oracle) re-ran the orientation match and a bounds-checked slice copy for
    // every pixel, and read the source down a column for 5-8. On a 6240x4160
    // JPEG, decode-to-resample alone, measured interleaved 2026-09-22:
    //
    //   orientation 3   731 -> 572 ms   (flip, rows reversed whole)
    //   orientation 6   774 -> 577 ms   (tiled transpose)
    //   orientation 8   859 -> 601 ms   (tiled transpose)
    //
    // The ingest no longer calls this: `square` reads the stored frame upright
    // inside the resample (scale_oriented, halflight::resample_oriented), which
    // skips the copy this still makes. `resize` and `frame` use it. Output is
    // byte-identical, since this moves the same values to the same places, and
    // zenc-bench.ts (in git history) checked that on real photos.
    //
    // The channel count is a const generic so each pixel copy compiles to a
    // fixed-size move.
    let data = match (f.gray, swapped) {
        (true, false) => flip::<1>(&f.data, sw, sh, o),
        (false, false) => flip::<3>(&f.data, sw, sh, o),
        (true, true) => transpose::<1>(&f.data, sw, sh, o),
        (false, true) => transpose::<3>(&f.data, sw, sh, o),
    };
    Frame { w: dw as u32, h: dh as u32, gray: f.gray, data, transfer: f.transfer }
}

/// Orientations 2, 3 and 4 keep the axes, so every destination row is one
/// source row: copied whole for 4, pixel order reversed for 2 and 3.
fn flip<const CH: usize>(src: &[f32], sw: usize, sh: usize, o: u8) -> Vec<f32> {
    let row = sw * CH;
    let mut out = vec![0.0f32; src.len()];
    for (dy, dst) in out.chunks_exact_mut(row).enumerate() {
        let sy = if o == 2 { dy } else { sh - 1 - dy };
        let line = &src[sy * row..(sy + 1) * row];
        if o == 4 {
            dst.copy_from_slice(line);
        } else {
            for (d, p) in dst.as_chunks_mut::<CH>().0.iter_mut().zip(line.as_chunks::<CH>().0.iter().rev()) {
                d.copy_from_slice(p);
            }
        }
    }
    out
}

/// Tile edge for `transpose`, in pixels.
const TILE: usize = 64;

/// Orientations 5-8 swap the axes, so a source COLUMN becomes a destination
/// row. In all four, the source x depends on the destination y alone and the
/// source y on the destination x alone, so the frame is walked in TILE x TILE
/// tiles: each destination row inside a tile is written front to back, and the
/// tile's source block stays in cache while all of its rows are read out.
fn transpose<const CH: usize>(src: &[f32], sw: usize, sh: usize, o: u8) -> Vec<f32> {
    let (dw, dh) = (sh, sw);
    let rev_x = matches!(o, 7 | 8); // sx = sw - 1 - dy, else sx = dy
    let rev_y = matches!(o, 6 | 7); // sy = sh - 1 - dx, else sy = dx
    let row = sw * CH;
    let mut out = vec![0.0f32; src.len()];
    for ty in (0..dh).step_by(TILE) {
        for tx in (0..dw).step_by(TILE) {
            let cols = TILE.min(dw - tx);
            for dy in ty..ty + TILE.min(dh - ty) {
                let sx = (if rev_x { sw - 1 - dy } else { dy }) * CH;
                let start = (dy * dw + tx) * CH;
                for (k, d) in out[start..start + cols * CH].as_chunks_mut::<CH>().0.iter_mut().enumerate() {
                    let dx = tx + k;
                    let s = (if rev_y { sh - 1 - dx } else { dx }) * row + sx;
                    d.copy_from_slice(&src[s..s + CH]);
                }
            }
        }
    }
    out
}

/// Resample to an exact size, still in linear light.
pub fn scale(f: &Frame, dw: u32, dh: u32, filter: Filter) -> Frame {
    let ch = if f.gray { 1 } else { 3 };
    Frame {
        w: dw,
        h: dh,
        gray: f.gray,
        transfer: f.transfer,
        data: resample(&f.data, f.w as usize, f.h as usize, ch, dw as usize, dh as usize, filter),
    }
}

/// Resample a STORED frame to an exact UPRIGHT size, reading it through the
/// orientation inside the resample rather than orienting a full-frame copy
/// first. halflight holds this bitwise equal to `scale(&orient(f, o), ..)`.
pub fn scale_oriented(f: &Frame, o: Orientation, dw: u32, dh: u32, filter: Filter) -> Frame {
    let ch = if f.gray { 1 } else { 3 };
    Frame {
        w: dw,
        h: dh,
        gray: f.gray,
        transfer: f.transfer,
        data: halflight::resample_oriented(&f.data, f.w as usize, f.h as usize, ch, o.halflight(), dw as usize, dh as usize, filter),
    }
}

/// Quantize once after resampling; the returned pixels can feed several encoders.
pub fn encoded(f: &Frame) -> DynamicImage {
    let t = f.transfer;
    if f.gray {
        let out: GrayImage = ImageBuffer::from_fn(f.w, f.h, |x, y| {
            Luma([t.enc(f.data[y as usize * f.w as usize + x as usize])])
        });
        DynamicImage::ImageLuma8(out)
    } else {
        let out: RgbImage = ImageBuffer::from_fn(f.w, f.h, |x, y| {
            let i = (y as usize * f.w as usize + x as usize) * 3;
            Rgb([t.enc(f.data[i]), t.enc(f.data[i + 1]), t.enc(f.data[i + 2])])
        });
        DynamicImage::ImageRgb8(out)
    }
}

pub fn save(f: &Frame, path: &str) -> Result<(), String> {
    encoded(f).save(Path::new(path)).map_err(|e| format!("cannot write {path}: {e}"))
}

pub fn parse_filter(s: Option<&str>) -> Result<Filter, String> {
    match s {
        Some("box") => Ok(Filter::Box),
        Some("lanczos3") => Ok(Filter::Lanczos3),
        Some("mitchell") => Ok(Filter::Mitchell),
        other => Err(format!("--filter wants box|lanczos3|mitchell, got {other:?}")),
    }
}

pub fn parse_transfer(s: Option<&str>) -> Result<TransferOption, String> {
    match s {
        Some("srgb") => Ok(TransferOption::Srgb),
        Some("g22") => Ok(TransferOption::G22),
        Some("auto") => Ok(TransferOption::Auto),
        other => Err(format!("--transfer wants auto|srgb|g22, got {other:?}")),
    }
}

/// Select a window. A crop is pure selection, so it commutes with the per-pixel
/// transfer function: cropping in linear light and cropping after the sRGB
/// encode give the same bytes. That is what lets `square` share this path.
pub fn crop(f: &Frame, x: u32, y: u32, w: u32, h: u32) -> Frame {
    let ch = if f.gray { 1 } else { 3 };
    let mut data = Vec::with_capacity((w * h) as usize * ch);
    for row in 0..h {
        let src = ((y + row) as usize * f.w as usize + x as usize) * ch;
        data.extend_from_slice(&f.data[src..src + w as usize * ch]);
    }
    Frame { w, h, gray: f.gray, data, transfer: f.transfer }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upright_orientation_keeps_the_decoded_allocation() {
        let f = tiny();
        let allocation = f.data.as_ptr();
        let out = orient(f, Orientation::Upright);
        assert_eq!(out.data.as_ptr(), allocation);
        assert_eq!(out.data, vec![1., 2., 3., 4., 5., 6.]);
    }

    #[test]
    fn orientation_boundary_rejects_every_invalid_exif_value() {
        for value in 0..=u8::MAX {
            assert_eq!(Orientation::try_from(value).is_ok(), (1..=8).contains(&value));
        }
    }

    #[test]
    fn explicit_transfer_overrides_profile_detection() {
        assert_eq!(TransferOption::Auto.resolve(None), Transfer::Srgb);
        assert_eq!(TransferOption::G22.resolve(None), Transfer::G22);
        assert_eq!(TransferOption::Srgb.resolve(None), Transfer::Srgb);
    }

    /// The per-pixel orient this module shipped until 2026-09-22, kept verbatim
    /// as the oracle for the tiled one. It is slow and obviously right, which
    /// is the only property an oracle needs.
    fn orient_reference(f: Frame, orientation: Orientation) -> Frame {
        if orientation == Orientation::Upright {
            return f;
        }
        let o = orientation as u8;
        let ch = if f.gray { 1usize } else { 3 };
        let (sw, sh) = (f.w as usize, f.h as usize);
        let swapped = o >= 5;
        let (dw, dh) = if swapped { (sh, sw) } else { (sw, sh) };
        let mut data = vec![0.0f32; dw * dh * ch];
        for dy in 0..dh {
            for dx in 0..dw {
                // dst(dx,dy) reads src(sx,sy); the mapping is the INVERSE of the
                // display transform each EXIF value names.
                let (sx, sy) = match o {
                    2 => (sw - 1 - dx, dy),              // mirror horizontal
                    3 => (sw - 1 - dx, sh - 1 - dy),     // rotate 180
                    4 => (dx, sh - 1 - dy),              // mirror vertical
                    5 => (dy, dx),                       // transpose
                    6 => (dy, sh - 1 - dx),              // rotate 90 CW
                    7 => (sw - 1 - dy, sh - 1 - dx),     // transverse
                    _ => (sw - 1 - dy, dx),              // 8: rotate 270 CW
                };
                let s = (sy * sw + sx) * ch;
                let d = (dy * dw + dx) * ch;
                data[d..d + ch].copy_from_slice(&f.data[s..s + ch]);
            }
        }
        Frame { w: dw as u32, h: dh as u32, gray: f.gray, data, transfer: f.transfer }
    }

    fn frame(w: u32, h: u32, gray: bool) -> Frame {
        let ch = if gray { 1 } else { 3 };
        // Every sample distinct, so a misplaced pixel or a torn triple shows.
        let data = (0..w * h * ch).map(|i| i as f32 * 0.5 + 0.125).collect();
        Frame { w, h, gray, data, transfer: Transfer::Srgb }
    }

    /// The hand-computed cases are 3x2, so none of them reaches a tile edge.
    /// These sizes do: under one 64px tile, crossing one, crossing two, and
    /// single-row and single-column frames that make one axis degenerate.
    /// Every orientation, both channel counts, against the oracle. Verified to
    /// fail on a wrong axis (1x5, orientation 7) and on a one-pixel tile-edge
    /// error (33x65, orientation 5).
    #[test]
    fn tiled_orient_matches_the_per_pixel_oracle() {
        let sizes = [(1, 1), (1, 5), (33, 1), (3, 2), (31, 7), (32, 32), (33, 65), (67, 45), (45, 67), (100, 31), (129, 96)];
        for (w, h) in sizes {
            for gray in [true, false] {
                for o in 1..=8u8 {
                    let orientation = Orientation::try_from(o).unwrap();
                    let got = orient(frame(w, h, gray), orientation);
                    let want = orient_reference(frame(w, h, gray), orientation);
                    assert_eq!((got.w, got.h), (want.w, want.h), "{w}x{h} gray={gray} orient {o} dims");
                    assert!(got.data == want.data, "{w}x{h} gray={gray} orient {o} samples differ");
                }
            }
        }
    }

    fn tiny() -> Frame {
        // 3x2, values chosen so every position is distinct
        Frame { w: 3, h: 2, gray: true, data: vec![1., 2., 3., 4., 5., 6.], transfer: Transfer::Srgb }
    }

    /// Orientation is pure permutation, so each case is checkable by hand.
    /// The mappings are the INVERSE display transforms, verified against a
    /// spatial rotation of a real photo below the unit level (in the shell
    /// pipeline's verification, since sips is not available to cargo test).
    #[test]
    fn orient_cases_match_hand_computed_answers() {
        // src:  1 2 3
        //       4 5 6
        let cases: [(u8, u32, u32, Vec<f32>); 8] = [
            (1, 3, 2, vec![1., 2., 3., 4., 5., 6.]),
            (2, 3, 2, vec![3., 2., 1., 6., 5., 4.]),         // mirror H
            (3, 3, 2, vec![6., 5., 4., 3., 2., 1.]),         // rot 180
            (4, 3, 2, vec![4., 5., 6., 1., 2., 3.]),         // mirror V
            (5, 2, 3, vec![1., 4., 2., 5., 3., 6.]),         // transpose
            (6, 2, 3, vec![4., 1., 5., 2., 6., 3.]),         // rot 90 CW
            (7, 2, 3, vec![6., 3., 5., 2., 4., 1.]),         // transverse
            (8, 2, 3, vec![3., 6., 2., 5., 1., 4.]),         // rot 270 CW
        ];
        for (o, w, h, want) in cases {
            let r = orient(tiny(), Orientation::try_from(o).unwrap());
            assert_eq!((r.w, r.h), (w, h), "orient {o} dims");
            assert_eq!(r.data, want, "orient {o} samples");
        }
    }

    /// Every orientation applied then inverted (or applied 4x for rotations)
    /// must return the original. Catches an inverse-vs-forward mix-up, which is
    /// the classic failure in this code and invisible on symmetric test data.
    #[test]
    fn orientations_compose_back_to_identity() {
        let f = tiny();
        for (o, inv) in [(2, 2), (3, 3), (4, 4), (5, 5), (6, 8), (7, 7), (8, 6)] {
            let r = orient(orient(tiny(), Orientation::try_from(o).unwrap()), Orientation::try_from(inv).unwrap());
            assert_eq!(r.data, f.data, "orient {o} then {inv} is not identity");
        }
    }

    /// The two tests above are GRAYSCALE, so neither can see a channel-stride
    /// bug: the permutation re-indexes pixels, and reading it as though it
    /// re-indexed samples would tear every RGB triple apart while leaving a
    /// 1-channel frame perfectly correct. Every colour photo in the library
    /// goes through this arm.
    #[test]
    fn rgb_triples_travel_as_one_pixel() {
        let (w, h) = (4u32, 3u32);
        let mut data = Vec::new();
        for i in 0..w * h {
            data.extend_from_slice(&[i as f32, i as f32 + 0.25, i as f32 + 0.5]);
        }
        let out = orient(Frame { w, h, gray: false, data, transfer: Transfer::Srgb }, Orientation::Rotate90);
        assert_eq!((out.w, out.h), (h, w));
        for px in out.data.as_chunks::<3>().0.iter() {
            assert_eq!(px[1], px[0] + 0.25, "green separated from its pixel");
            assert_eq!(px[2], px[0] + 0.5, "blue separated from its pixel");
        }
        // and it is a permutation: the same pixels, each exactly once
        let mut seen: Vec<u32> = out.data.as_chunks::<3>().0.iter().map(|p| p[0] as u32).collect();
        seen.sort_unstable();
        assert_eq!(seen, (0..w * h).collect::<Vec<_>>());
    }
}

#[cfg(test)]
mod icc_tests {
    use super::*;

    /// Build a minimal ICC carrying one TRC tag, which is all `classify` reads.
    fn icc(sig: &[u8; 4], body: &[u8]) -> Vec<u8> {
        let mut p = vec![0u8; 132];
        p[128..132].copy_from_slice(&1u32.to_be_bytes());
        let off = 144u32;
        p.extend_from_slice(sig);
        p.extend_from_slice(&off.to_be_bytes());
        p.extend_from_slice(&(body.len() as u32).to_be_bytes());
        while p.len() < off as usize { p.push(0) }
        p.extend_from_slice(body);
        p
    }
    fn curv_gamma(g: f32) -> Vec<u8> {
        let mut b = b"curv".to_vec();
        b.extend_from_slice(&0u32.to_be_bytes());
        b.extend_from_slice(&1u32.to_be_bytes());
        b.extend_from_slice(&(((g * 256.0).round()) as u16).to_be_bytes());
        b
    }
    fn curv_table(n: u32) -> Vec<u8> {
        let mut b = b"curv".to_vec();
        b.extend_from_slice(&0u32.to_be_bytes());
        b.extend_from_slice(&n.to_be_bytes());
        b.extend(std::iter::repeat_n(0u8, n as usize * 2));
        b
    }

    #[test]
    fn classify_reads_the_curve_and_defaults_to_srgb() {
        // The two the corpus actually contains, by their measured shapes.
        assert_eq!(classify(Some(&icc(b"kTRC", &curv_gamma(2.1992)))), Transfer::G22,
            "the Monochrom declares 2.1992, which is 2.2 within a u8Fixed8 tick");
        assert_eq!(classify(Some(&icc(b"rTRC", &curv_table(1024)))), Transfer::Srgb,
            "an sRGB profile carries a sampled table, not a gamma");

        // Absent is sRGB rather than unknown: 43 of this corpus's JPEGs carry
        // no ICC at all and are sRGB by the EXIF convention.
        assert_eq!(classify(None), Transfer::Srgb);
        assert_eq!(classify(Some(&[0u8; 8])), Transfer::Srgb, "a truncated profile must not panic");

        // Anything that is not ~2.2 stays on sRGB rather than guessing.
        assert_eq!(classify(Some(&icc(b"kTRC", &curv_gamma(1.8)))), Transfer::Srgb);
        assert_eq!(classify(Some(&icc(b"rTRC", b"para\0\0\0\0\0\0\0\0\0\0\0\0"))), Transfer::Srgb);
    }

    /// The round trip must use ONE curve at both ends. The first version of
    /// Auto resolved it inside load_linear and left the caller holding Auto,
    /// whose fallthrough is sRGB, so a Monochrom frame decoded at gamma 2.2
    /// and re-encoded at sRGB and matched neither explicit setting. A frame
    /// now carries its resolved curve, which is what makes that unwritable.
    #[test]
    fn a_frame_encodes_with_the_curve_it_decoded_with() {
        for t in [Transfer::Srgb, Transfer::G22] {
            let f = Frame { w: 2, h: 1, gray: true, transfer: t, data: vec![t.dec8(40), t.dec8(200)] };
            // no averaging happens, so both samples must return exactly
            assert_eq!(t.enc(f.data[0]), 40, "{t:?} lost the low sample");
            assert_eq!(t.enc(f.data[1]), 200, "{t:?} lost the high sample");
            // and the mismatched pairing, which is what the bug did, must not
            let other = if t == Transfer::Srgb { Transfer::G22 } else { Transfer::Srgb };
            assert_ne!(other.enc(f.data[0]), 40, "the two curves are indistinguishable here, so this test proves nothing");
        }
    }

    /// Auto must resolve before any sample is touched; if it ever reached the
    /// loops it would silently behave as sRGB and the Monochrom files would
    /// regress by 4 codes with nothing failing.
    #[test]
    fn auto_never_reaches_the_sample_path() {
        assert_eq!(Transfer::G22.dec8(128).to_bits(), g22_to_linear(128).to_bits());
        assert_eq!(Transfer::Srgb.dec8(128).to_bits(), srgb_to_linear(128).to_bits());
    }

    /// Check the complete u16 domain through each loader arm, including alpha
    /// stripping and channel order. Bit equality protects resampling and the
    /// content-addressed output bytes; an approximate curve is insufficient.
    #[test]
    fn all_16_bit_loader_samples_match_the_original_formula() {
        use image::{LumaA, Rgba};
        for (option, curve) in [(TransferOption::Srgb, Transfer::Srgb), (TransferOption::G22, Transfer::G22)] {
            // Keep the original scalar formula as a compatibility oracle after
            // moving production conversion into halflight.
            let expected: Vec<f32> = (0..=u16::MAX).map(|c| {
                let s = c as f32 / 65535.0;
                match curve {
                    Transfer::G22 => s.powf(2.2),
                    Transfer::Srgb => {
                        if s <= 0.040_449_936 { s / 12.92 } else { ((s + 0.055) / 1.055).powf(2.4) }
                    }
                }
            }).collect();
            let luma = ImageBuffer::from_fn(256, 256, |x, y| Luma([(y * 256 + x) as u16]));
            let alpha = ImageBuffer::from_fn(256, 256, |x, y| LumaA([(y * 256 + x) as u16, x as u16]));
            for image in [DynamicImage::ImageLuma16(luma), DynamicImage::ImageLumaA16(alpha)] {
                let frame = from_decoded(image, None, option).unwrap();
                assert!(frame.gray);
                assert_eq!(frame.transfer, curve);
                assert_eq!(frame.data.len(), expected.len());
                for (actual, want) in frame.data.iter().zip(&expected) {
                    assert_eq!(actual.to_bits(), want.to_bits());
                }
            }
            // All channels traverse the entire domain in different orders.
            let channels = |x: u32, y: u32| {
                let c = (y * 256 + x) as u16;
                [c, c.wrapping_add(12345), u16::MAX - c]
            };
            let rgb = ImageBuffer::from_fn(256, 256, |x, y| Rgb(channels(x, y)));
            let rgba = ImageBuffer::from_fn(256, 256, |x, y| {
                let [r, g, b] = channels(x, y);
                Rgba([r, g, b, x as u16])
            });
            for image in [DynamicImage::ImageRgb16(rgb), DynamicImage::ImageRgba16(rgba)] {
                let frame = from_decoded(image, None, option).unwrap();
                assert!(!frame.gray);
                assert_eq!(frame.transfer, curve);
                assert_eq!(frame.data.len(), expected.len() * 3);
                for (c, actual) in frame.data.as_chunks::<3>().0.iter().enumerate() {
                    for (sample, code) in actual.iter().zip(channels(c as u32 % 256, c as u32 / 256)) {
                        assert_eq!(sample.to_bits(), expected[code as usize].to_bits());
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod gray_tests {
    use super::*;
    use image::ImageBuffer;

    /// The decision lives inside `load_linear`, so the only honest way to test
    /// it is through a real file. These fixtures are a few bytes and the temp
    /// file is removed on the way out.
    fn load_png<F: FnOnce(&Path)>(name: &str, write: F) -> Frame {
        let mut path = std::env::temp_dir();
        path.push(format!("zenc-gray-{name}-{}.png", std::process::id()));
        write(&path);
        let f = load_linear(path.to_str().unwrap(), TransferOption::Srgb).expect("fixture must load");
        std::fs::remove_file(&path).ok();
        f
    }

    fn rgb8(name: &str, w: u32, h: u32, px: &[[u8; 3]]) -> Frame {
        load_png(name, |p| {
            let img: RgbImage = ImageBuffer::from_fn(w, h, |x, y| Rgb(px[(y * w + x) as usize]));
            img.save(p).expect("write fixture");
        })
    }

    /// The defect this arm exists for: one photo shipped a grayscale JPG tier
    /// beside a yuv420 AVIF, because the JPEG encoder scanned for channel
    /// equality and the resample path did not.
    #[test]
    fn an_rgb_container_with_equal_channels_loads_as_gray() {
        let px = [[0u8, 0, 0], [10, 10, 10], [200, 200, 200], [255, 255, 255]];
        let f = rgb8("equal", 2, 2, &px);
        assert!(f.gray, "channel-equal RGB must load as a 1-channel frame");
        assert_eq!(f.data.len(), 4, "one sample per pixel, not three");
    }

    /// The kept channel is R, decoded with the frame's own curve. Stated
    /// bitwise because this is what makes the JPEG tier byte-identical across
    /// the change: the encoder was already taking `p[0]`.
    #[test]
    fn the_gray_plane_is_the_sources_r_channel() {
        let px = [[3u8, 3, 3], [64, 64, 64], [128, 128, 128], [251, 251, 251]];
        let f = rgb8("rchan", 4, 1, &px);
        assert!(f.gray);
        for (i, p) in px.iter().enumerate() {
            assert_eq!(
                f.data[i].to_bits(),
                Transfer::Srgb.dec8(p[0]).to_bits(),
                "sample {i} is not the decoded R channel"
            );
        }
    }

    /// ONE differing sample anywhere keeps all three channels. A near-miss is
    /// the case worth pinning, since an approximate scan would fold a
    /// desaturated colour photo to gray and there is no undoing that.
    #[test]
    fn one_unequal_sample_keeps_the_frame_in_colour() {
        for (name, last) in [("blue", [255u8, 255, 254]), ("green", [255, 254, 255])] {
            let px = [[0u8, 0, 0], [10, 10, 10], [200, 200, 200], last];
            let f = rgb8(name, 2, 2, &px);
            assert!(!f.gray, "{name}: a single unequal sample must keep 3 channels");
            assert_eq!(f.data.len(), 12);
        }
    }

    /// 16-bit sources take their own arm (a HIF arrives as a 16-bit TIFF), so
    /// the scan has to be on both or the two flavours of one photo disagree
    /// about what it is.
    #[test]
    fn the_16_bit_arm_decides_the_same_way() {
        let equal = load_png("eq16", |p| {
            let img: ImageBuffer<Rgb<u16>, Vec<u16>> = ImageBuffer::from_fn(2, 1, |x, _| {
                Rgb([[300u16, 300, 300], [60000, 60000, 60000]][x as usize])
            });
            img.save(p).expect("write fixture");
        });
        assert!(equal.gray, "channel-equal 16-bit RGB must load as gray");
        assert_eq!(equal.data.len(), 2);

        let colour = load_png("ne16", |p| {
            let img: ImageBuffer<Rgb<u16>, Vec<u16>> = ImageBuffer::from_fn(2, 1, |x, _| {
                Rgb([[300u16, 300, 300], [60000, 60000, 59999]][x as usize])
            });
            img.save(p).expect("write fixture");
        });
        assert!(!colour.gray);
        assert_eq!(colour.data.len(), 6);
    }

    /// `save` writing 1 channel is what the shell reads with `sips -g space`
    /// to pick `--yuv 400`, so the round trip is the actual interface.
    #[test]
    fn a_gray_frame_saves_as_a_gray_png() {
        let px = [[9u8, 9, 9], [77, 77, 77], [180, 180, 180], [240, 240, 240]];
        let f = rgb8("save", 2, 2, &px);
        let mut out = std::env::temp_dir();
        out.push(format!("zenc-gray-save-out-{}.png", std::process::id()));
        save(&f, out.to_str().unwrap()).expect("save must succeed");
        let back = load_linear(out.to_str().unwrap(), TransferOption::Srgb).expect("reload");
        std::fs::remove_file(&out).ok();
        assert!(back.gray, "a gray frame must not widen on the way to disk");
        assert_eq!(back.data, f.data, "the round trip must be exact at 8 bits");
    }

    /// Resampling is per-channel, so the plane this arm keeps is bitwise the R
    /// plane the three-channel arm would have produced. That is the whole
    /// reason the change re-mints AVIF URLs and no JPEG ones, and the two
    /// channel counts are separate monomorphisations, so it is pinned rather
    /// than assumed.
    #[test]
    fn a_resampled_gray_plane_equals_the_resampled_r_plane() {
        let (w, h) = (7u32, 5u32);
        let mut one = Vec::new();
        let mut three = Vec::new();
        for i in 0..w * h {
            let v = (i * 7 % 251) as f32 / 251.0;
            one.push(v);
            three.extend_from_slice(&[v, v, v]);
        }
        for filter in [Filter::Box, Filter::Lanczos3, Filter::Mitchell] {
            let g = scale(
                &Frame { w, h, gray: true, data: one.clone(), transfer: Transfer::Srgb },
                3,
                2,
                filter,
            );
            let c = scale(
                &Frame { w, h, gray: false, data: three.clone(), transfer: Transfer::Srgb },
                3,
                2,
                filter,
            );
            assert_eq!(g.data.len() * 3, c.data.len());
            for (i, s) in g.data.iter().enumerate() {
                assert_eq!(
                    s.to_bits(),
                    c.data[i * 3].to_bits(),
                    "{filter:?} sample {i} left the R plane"
                );
            }
        }
    }
}
