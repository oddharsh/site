// `zenc jpegtran`: a Rust port of `jpegtran -copy all -progressive` from
// mozjpeg 4.1.5, the step add-photos.sh phase 2 runs on every R2 share copy.
// The goal is byte identity with the C tool, so the from-source mozjpeg build
// can retire; tools/photos/jpegtran-diff.ts is the oracle that checks it.
//
// Scope is what the pipeline feeds it: 8-bit Huffman JPEGs (baseline,
// extended or progressive) in grayscale or YCbCr. Anything else (RGB, CMYK,
// 12-bit, arithmetic coding) exits nonzero, as does any input libjpeg would
// only warn about, because jpegtran exits 2 on a warning and phase 2 already
// keeps the original bytes on any nonzero exit.

mod decode;
mod encode;

pub fn transcode(input: &[u8]) -> Result<Vec<u8>, String> {
    let source = decode::decode(input)?;
    encode::encode(&source)
}

pub fn run(args: &[String]) -> i32 {
    let (input, output) = match args {
        [input, output] => (input, output),
        _ => {
            eprintln!("usage: zenc jpegtran <input.jpg> <output.jpg>");
            eprintln!("same bytes as mozjpeg 4.1.5 `jpegtran -copy all -progressive`");
            return 1;
        }
    };
    let data = match std::fs::read(input) {
        Ok(data) => data,
        Err(e) => {
            eprintln!("zenc jpegtran: cannot read {input}: {e}");
            return 1;
        }
    };
    match transcode(&data) {
        Ok(bytes) => match std::fs::write(output, bytes) {
            Ok(()) => 0,
            Err(e) => {
                eprintln!("zenc jpegtran: cannot write {output}: {e}");
                1
            }
        },
        Err(e) => {
            eprintln!("zenc jpegtran: {input}: {e}");
            1
        }
    }
}

// Inputs pinned from tools/photos/jpegtran-diff.ts, each beside the bytes
// mozjpeg 4.1.5 `jpegtran -progressive -copy all` wrote for it on 2026-12-18.
#[cfg(test)]
mod tests {
    use super::transcode;

    macro_rules! pinned {
        ($name:ident, $file:literal) => {
            #[test]
            fn $name() {
                let input = include_bytes!(concat!("fixtures/", $file, ".jpg"));
                let expected = include_bytes!(concat!("fixtures/", $file, ".out.jpg"));
                assert_eq!(transcode(input).as_deref(), Ok(&expected[..]));
            }
        };
    }

    // Exif APP1 first: jpegtran writes no JFIF APP0 and forces 1x1 sampling.
    pinned!(gray_exif_first, "gray-exif-first");
    pinned!(yuv411_baseline_restart, "yuv411-baseline-restart");
    pinned!(yuv420_progressive_restart, "yuv420-progressive-restart");
    // The shape add-photos.sh feeds it from a HIF: zenc -q 100 --yuv 422.
    pinned!(yuv422_q100_baseline, "yuv422-q100-baseline");
    pinned!(yuv444_comment, "yuv444-comment");

    // jpegtran warns and exits 2 here, so add-photos.sh keeps the original.
    #[test]
    fn corrupt_premature_end_is_refused() {
        let input = include_bytes!("fixtures/corrupt-premature-end.jpg");
        assert_eq!(
            transcode(input),
            Err("corrupt JPEG data: premature end of data segment".to_string())
        );
    }
}
