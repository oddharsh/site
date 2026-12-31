// Coefficient decode of a JPEG, keeping exactly what mozjpeg 4.1.5's
// `jpeg_read_coefficients` plus `jcopy_markers_setup(JCOPYOPT_ALL)` keep: the
// quantized DCT blocks, the quantization tables, the frame's component layout,
// the JFIF fields `jpeg_copy_critical_parameters` copies, and every APPn and
// COM segment in file order.
//
// libjpeg tolerates damage with a warning and keeps going; jpegtran then exits
// 2, and add-photos.sh treats any nonzero exit as "keep the original bytes".
// So every condition that is a libjpeg WARNMS (or ERREXIT) is an error here,
// and the caller's fallback is unchanged. File:line references are to the
// mozjpeg-4.1.5 tarball.

pub(super) type Block = [i16; 64];

/// `jpeg_natural_order` (jutils.c:56), including the 16 trailing 63s that
/// libjpeg's decoders index when corrupt run lengths push k past 63.
pub(super) const NATURAL: [usize; 80] = [
    0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20,
    13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59,
    52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63,
    63, 63, 63, 63, 63, 63,
];

pub(super) struct Component {
    pub id: u8,
    pub h: usize,
    pub v: usize,
    pub tq: usize,
    pub width_in_blocks: usize,
    pub height_in_blocks: usize,
    /// Blocks per stored row: MCU-padded, so interleaved scans can write their
    /// edge blocks. The encoder reads only `width_in_blocks` of each row.
    pub stride: usize,
    pub blocks: Vec<Block>,
    /// The table this component's first scan latched (jdinput.c
    /// latch_quant_tables); jpeg_copy_critical_parameters (jctrans.c:138)
    /// refuses a file that redefined the slot afterwards.
    latched: Option<[u16; 64]>,
    /// Per-coefficient successive-approximation state, for the progression
    /// checks jdphuff.c start_pass_phuff_decoder warns on.
    coef_bits: [i32; 64],
}

impl Component {
    pub fn block(&self, row: usize, col: usize) -> &Block {
        &self.blocks[row * self.stride + col]
    }
}

pub(super) struct Jfif {
    pub major: u8,
    pub minor: u8,
    pub unit: u8,
    pub x_density: u16,
    pub y_density: u16,
}

pub(super) struct Source {
    pub width: usize,
    pub height: usize,
    pub max_h: usize,
    pub max_v: usize,
    pub components: Vec<Component>,
    pub quant: [Option<[u16; 64]>; 4],
    /// (marker byte, payload without the length field), in file order.
    pub markers: Vec<(u8, Vec<u8>)>,
    pub jfif: Option<Jfif>,
}

#[derive(Clone)]
struct Huffman {
    maxcode: [i32; 18],
    valoffset: [i32; 17],
    values: Vec<u8>,
}

impl Huffman {
    // jdhuff.c jpeg_make_d_derived_tbl, minus the lookahead table.
    fn new(bits: &[u8; 17], values: Vec<u8>, is_dc: bool) -> Result<Self, String> {
        let mut huffsize = Vec::with_capacity(256);
        for (l, &count) in bits.iter().enumerate().skip(1) {
            for _ in 0..count {
                huffsize.push(l as u32);
            }
        }
        let mut huffcode = Vec::with_capacity(huffsize.len());
        let mut code: u32 = 0;
        let mut si = huffsize.first().copied().unwrap_or(0);
        let mut p = 0;
        while p < huffsize.len() {
            while p < huffsize.len() && huffsize[p] == si {
                huffcode.push(code);
                code += 1;
                p += 1;
            }
            if u64::from(code) >= 1u64 << si {
                return Err("bogus Huffman table definition".into());
            }
            code <<= 1;
            si += 1;
        }
        let mut maxcode = [-1i32; 18];
        let mut valoffset = [0i32; 17];
        let mut p = 0usize;
        for l in 1..=16 {
            if bits[l] > 0 {
                valoffset[l] = p as i32 - huffcode[p] as i32;
                p += bits[l] as usize;
                maxcode[l] = huffcode[p - 1] as i32;
            }
        }
        maxcode[17] = i32::MAX;
        if is_dc && values.iter().any(|&v| v > 15) {
            return Err("bogus Huffman table definition".into());
        }
        Ok(Huffman {
            maxcode,
            valoffset,
            values,
        })
    }
}

struct Bits<'a> {
    data: &'a [u8],
    pos: usize,
    acc: u64,
    nbits: u32,
    /// Bits in `acc` that came from the file; the rest are the zeros libjpeg
    /// inserts after hitting a marker, and consuming one is JWRN_HIT_MARKER.
    real: u32,
    hit_marker: bool,
}

impl<'a> Bits<'a> {
    fn fill(&mut self) {
        while self.nbits <= 56 {
            if !self.hit_marker && self.pos < self.data.len() {
                let byte = self.data[self.pos];
                if byte == 0xFF {
                    match self.data.get(self.pos + 1) {
                        Some(0x00) => self.pos += 2,
                        _ => {
                            self.hit_marker = true;
                            continue;
                        }
                    }
                } else {
                    self.pos += 1;
                }
                self.acc |= u64::from(byte) << (56 - self.nbits);
                self.nbits += 8;
                self.real += 8;
            } else {
                self.nbits += 8;
            }
        }
    }

    fn get(&mut self, n: u32) -> Result<u32, String> {
        if n == 0 {
            return Ok(0);
        }
        if self.nbits < n {
            self.fill();
        }
        if n > self.real {
            return Err("corrupt JPEG data: premature end of data segment".into());
        }
        let value = (self.acc >> (64 - n)) as u32;
        self.acc <<= n;
        self.nbits -= n;
        self.real -= n;
        Ok(value)
    }

    fn decode(&mut self, table: &Huffman) -> Result<u8, String> {
        let mut code = self.get(1)? as i32;
        let mut l = 1;
        while code > table.maxcode[l] {
            code = (code << 1) | self.get(1)? as i32;
            l += 1;
            if l > 16 {
                return Err("corrupt JPEG data: bad Huffman code".into());
            }
        }
        let index = (table.valoffset[l] + code) as usize;
        table
            .values
            .get(index)
            .copied()
            .ok_or_else(|| "corrupt JPEG data: bad Huffman code".into())
    }

    /// Drops buffered bits at the end of a scan or restart interval, leaving
    /// `pos` at the first byte it did not read. Only the final partial byte
    /// may be left: jdhuff.c finish_pass_huff and process_restart count whole
    /// leftover bytes as discarded, which is JWRN_EXTRANEOUS_DATA.
    fn reset(&mut self) -> Result<(), String> {
        if self.real >= 8 {
            return Err(format!(
                "corrupt JPEG data: {} extraneous bytes in entropy-coded segment",
                self.real / 8
            ));
        }
        self.acc = 0;
        self.nbits = 0;
        self.real = 0;
        self.hit_marker = false;
        Ok(())
    }
}

fn extend(value: u32, size: u32) -> i32 {
    let v = value as i32;
    if size == 0 {
        0
    } else if v < 1 << (size - 1) {
        v + (-1 << size) + 1
    } else {
        v
    }
}

struct ScanSpec {
    comps: Vec<usize>,
    ss: usize,
    se: usize,
    ah: u32,
    al: u32,
}

pub(super) fn decode(data: &[u8]) -> Result<Source, String> {
    if data.len() < 2 || data[0] != 0xFF || data[1] != 0xD8 {
        return Err("not a JPEG file: starts with something other than SOI".into());
    }
    let mut pos = 2usize;
    let mut source: Option<Source> = None;
    let mut progressive = false;
    let mut quant: [Option<[u16; 64]>; 4] = [None; 4];
    let mut dc_tables: [Option<Huffman>; 4] = [None, None, None, None];
    let mut ac_tables: [Option<Huffman>; 4] = [None, None, None, None];
    let mut markers: Vec<(u8, Vec<u8>)> = Vec::new();
    let mut jfif: Option<Jfif> = None;
    let mut adobe_transform: Option<u8> = None;
    let mut restart_interval = 0usize;
    let mut scans = 0usize;

    loop {
        let marker = next_marker(data, &mut pos)?;
        match marker {
            0xD9 => break,
            0xD8 => return Err("invalid JPEG file structure: two SOI markers".into()),
            0xD0..=0xD7 | 0x01 => {}
            0xC0..=0xC2 => {
                if source.is_some() {
                    return Err("invalid JPEG file structure: two SOF markers".into());
                }
                progressive = marker == 0xC2;
                let body = segment(data, &mut pos)?;
                source = Some(parse_sof(body)?);
            }
            0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF => {
                return Err(format!(
                    "unsupported JPEG process: SOF type 0x{marker:02x} (only baseline, extended and progressive Huffman are ported)"
                ));
            }
            0xC4 => {
                let body = segment(data, &mut pos)?;
                parse_dht(body, &mut dc_tables, &mut ac_tables)?;
            }
            0xDB => {
                let body = segment(data, &mut pos)?;
                parse_dqt(body, &mut quant)?;
            }
            0xDD => {
                let body = segment(data, &mut pos)?;
                if body.len() != 2 {
                    return Err("bogus marker length in DRI".into());
                }
                restart_interval = usize::from(u16::from_be_bytes([body[0], body[1]]));
            }
            0xCC | 0xDC => {
                segment(data, &mut pos)?;
            }
            0xE0..=0xEF | 0xFE => {
                let body = segment(data, &mut pos)?;
                if marker == 0xE0 && body.len() >= 14 && body.starts_with(b"JFIF\0") {
                    // jdmarker.c examine_app0; a later JFIF overwrites an earlier one.
                    if body[5] != 1 {
                        return Err(format!(
                            "warning: unknown JFIF revision number {}.{:02}",
                            body[5], body[6]
                        ));
                    }
                    jfif = Some(Jfif {
                        major: body[5],
                        minor: body[6],
                        unit: body[7],
                        x_density: u16::from_be_bytes([body[8], body[9]]),
                        y_density: u16::from_be_bytes([body[10], body[11]]),
                    });
                }
                if marker == 0xEE && body.len() >= 12 && body.starts_with(b"Adobe") {
                    adobe_transform = Some(body[11]);
                }
                markers.push((marker, body.to_vec()));
            }
            0xDA => {
                let src = source
                    .as_mut()
                    .ok_or("invalid JPEG file structure: SOS before SOF")?;
                let body = segment(data, &mut pos)?;
                let scan = parse_sos(body, src, progressive)?;
                for &ci in &scan.spec.comps {
                    let comp = &mut src.components[ci];
                    if comp.latched.is_none() {
                        comp.latched = Some(quant[comp.tq].ok_or_else(|| {
                            format!("quantization table 0x{:02x} was not defined", comp.tq)
                        })?);
                    }
                }
                decode_scan(
                    data,
                    &mut pos,
                    src,
                    &scan,
                    progressive,
                    restart_interval,
                    &dc_tables,
                    &ac_tables,
                )?;
                scans += 1;
            }
            _ => return Err(format!("unsupported marker type 0x{marker:02x}")),
        }
    }

    let mut source = source.ok_or("JPEG datastream contains no image")?;
    if scans == 0 {
        return Err("JPEG datastream contains no image".into());
    }
    // jpeg_copy_critical_parameters (jctrans.c:132-143).
    for comp in &source.components {
        let slot = quant[comp.tq]
            .ok_or_else(|| format!("quantization table 0x{:02x} was not defined", comp.tq))?;
        if let Some(latched) = comp.latched {
            if latched != slot {
                return Err(format!(
                    "cannot transcode due to multiple use of quantization table {}",
                    comp.tq
                ));
            }
        }
    }
    // jdapimin.c default_decompress_parms: what jpeg_color_space the
    // destination inherits. Only grayscale and YCbCr get mozjpeg's scan search.
    match source.components.len() {
        1 => {}
        3 => {
            if jfif.is_none() {
                match adobe_transform {
                    Some(0) => return Err("unsupported: RGB JPEG (Adobe transform 0)".into()),
                    Some(1) => {}
                    Some(t) => {
                        return Err(format!("warning: unknown Adobe color transform code {t}"))
                    }
                    None => {
                        let ids: Vec<u8> = source.components.iter().map(|c| c.id).collect();
                        if ids == [82, 71, 66] {
                            return Err("unsupported: RGB JPEG (component IDs R, G, B)".into());
                        }
                    }
                }
            }
        }
        n => {
            return Err(format!(
                "unsupported: {n}-component JPEG (only 1 and 3 are ported)"
            ))
        }
    }
    source.quant = quant;
    source.markers = markers;
    source.jfif = jfif;
    Ok(source)
}

// jdmarker.c next_marker: any byte skipped to reach a marker is
// JWRN_EXTRANEOUS_DATA, and an FF 00 pair outside a scan counts as skipped.
fn next_marker(data: &[u8], pos: &mut usize) -> Result<u8, String> {
    let mut discarded = 0usize;
    loop {
        while *pos < data.len() && data[*pos] != 0xFF {
            discarded += 1;
            *pos += 1;
        }
        while *pos < data.len() && data[*pos] == 0xFF {
            *pos += 1;
        }
        let Some(&c) = data.get(*pos) else {
            return Err("premature end of JPEG file".into());
        };
        *pos += 1;
        if c != 0 {
            if discarded > 0 {
                return Err(format!(
                    "corrupt JPEG data: {discarded} extraneous bytes before marker 0x{c:02x}"
                ));
            }
            return Ok(c);
        }
        discarded += 2;
    }
}

fn segment<'a>(data: &'a [u8], pos: &mut usize) -> Result<&'a [u8], String> {
    if *pos + 2 > data.len() {
        return Err("premature end of JPEG file".into());
    }
    let len = usize::from(u16::from_be_bytes([data[*pos], data[*pos + 1]]));
    if len < 2 {
        return Err("bogus marker length".into());
    }
    if *pos + len > data.len() {
        return Err("premature end of JPEG file".into());
    }
    let body = &data[*pos + 2..*pos + len];
    *pos += len;
    Ok(body)
}

fn parse_sof(body: &[u8]) -> Result<Source, String> {
    if body.len() < 6 {
        return Err("bogus marker length in SOF".into());
    }
    if body[0] != 8 {
        return Err(format!("unsupported JPEG data precision {}", body[0]));
    }
    let height = usize::from(u16::from_be_bytes([body[1], body[2]]));
    let width = usize::from(u16::from_be_bytes([body[3], body[4]]));
    let n = usize::from(body[5]);
    if height == 0 || width == 0 || n == 0 {
        return Err("empty JPEG image (DNL not supported)".into());
    }
    if body.len() != 6 + 3 * n {
        return Err("bogus marker length in SOF".into());
    }
    if width > 65500 || height > 65500 {
        return Err("maximum supported image dimension is 65500 pixels".into());
    }
    let mut raw = Vec::with_capacity(n);
    for i in 0..n {
        let b = &body[6 + 3 * i..9 + 3 * i];
        let (h, v, tq) = (
            usize::from(b[1] >> 4),
            usize::from(b[1] & 15),
            usize::from(b[2]),
        );
        if !(1..=4).contains(&h) || !(1..=4).contains(&v) {
            return Err("bogus sampling factors".into());
        }
        if tq > 3 {
            return Err(format!("bogus quantization table index {tq}"));
        }
        raw.push((b[0], h, v, tq));
    }
    let max_h = raw.iter().map(|c| c.1).max().unwrap_or(1);
    let max_v = raw.iter().map(|c| c.2).max().unwrap_or(1);
    let mcus_x = width.div_ceil(8 * max_h);
    let mcus_y = height.div_ceil(8 * max_v);
    let components = raw
        .into_iter()
        .map(|(id, h, v, tq)| {
            let stride = mcus_x * h;
            Component {
                id,
                h,
                v,
                tq,
                width_in_blocks: (width * h).div_ceil(8 * max_h),
                height_in_blocks: (height * v).div_ceil(8 * max_v),
                stride,
                blocks: vec![[0i16; 64]; stride * mcus_y * v],
                latched: None,
                coef_bits: [-1; 64],
            }
        })
        .collect();
    Ok(Source {
        width,
        height,
        max_h,
        max_v,
        components,
        quant: [None; 4],
        markers: Vec::new(),
        jfif: None,
    })
}

fn parse_dqt(mut body: &[u8], quant: &mut [Option<[u16; 64]>; 4]) -> Result<(), String> {
    while !body.is_empty() {
        let (pq, tq) = (body[0] >> 4, usize::from(body[0] & 15));
        if tq > 3 {
            return Err(format!("bogus DQT index {tq}"));
        }
        let width = if pq != 0 { 2 } else { 1 };
        if body.len() < 1 + 64 * width {
            return Err("bogus marker length in DQT".into());
        }
        let mut table = [0u16; 64];
        for (i, &natural) in NATURAL[..64].iter().enumerate() {
            table[natural] = if width == 2 {
                u16::from_be_bytes([body[1 + 2 * i], body[2 + 2 * i]])
            } else {
                u16::from(body[1 + i])
            };
        }
        quant[tq] = Some(table);
        body = &body[1 + 64 * width..];
    }
    Ok(())
}

fn parse_dht(
    mut body: &[u8],
    dc: &mut [Option<Huffman>; 4],
    ac: &mut [Option<Huffman>; 4],
) -> Result<(), String> {
    while !body.is_empty() {
        if body.len() < 17 {
            return Err("bogus marker length in DHT".into());
        }
        let (class, index) = (body[0] >> 4, usize::from(body[0] & 15));
        let mut bits = [0u8; 17];
        bits[1..].copy_from_slice(&body[1..17]);
        let count: usize = bits.iter().map(|&b| usize::from(b)).sum();
        if count > 256 || body.len() < 17 + count {
            return Err("bogus Huffman table definition".into());
        }
        if index > 3 {
            return Err(format!("bogus DHT index {index}"));
        }
        let values = body[17..17 + count].to_vec();
        if class == 0 {
            dc[index] = Some(Huffman::new(&bits, values, true)?);
        } else {
            ac[index] = Some(Huffman::new(&bits, values, false)?);
        }
        body = &body[17 + count..];
    }
    Ok(())
}

fn parse_sos(
    body: &[u8],
    src: &mut Source,
    progressive: bool,
) -> Result<ScanSpecWithTables, String> {
    let n = usize::from(*body.first().ok_or("bogus marker length in SOS")?);
    if body.len() != 1 + 2 * n + 3 || n == 0 || n > 4 {
        return Err("bogus marker length in SOS".into());
    }
    let mut comps = Vec::with_capacity(n);
    let mut tables = Vec::with_capacity(n);
    for i in 0..n {
        let (cs, t) = (body[1 + 2 * i], body[2 + 2 * i]);
        let ci = src
            .components
            .iter()
            .position(|c| c.id == cs)
            .ok_or_else(|| format!("invalid component ID {cs} in SOS"))?;
        if comps.contains(&ci) {
            return Err(format!("invalid component ID {cs} in SOS"));
        }
        comps.push(ci);
        tables.push((usize::from(t >> 4), usize::from(t & 15)));
    }
    let ss = usize::from(body[1 + 2 * n]);
    let se = usize::from(body[2 + 2 * n]);
    let ah = u32::from(body[3 + 2 * n] >> 4);
    let al = u32::from(body[3 + 2 * n] & 15);
    if n > 1 {
        let blocks: usize = comps
            .iter()
            .map(|&ci| src.components[ci].h * src.components[ci].v)
            .sum();
        if blocks > 10 {
            return Err("sampling factors too large for interleaved scan".into());
        }
    }
    if progressive {
        // jdphuff.c start_pass_phuff_decoder.
        let dc_band = ss == 0;
        let mut bad = if dc_band {
            se != 0
        } else {
            ss > se || se > 63 || n != 1
        };
        if ah != 0 && al != ah - 1 {
            bad = true;
        }
        if al > 13 {
            bad = true;
        }
        if bad {
            return Err(format!(
                "invalid progressive parameters Ss={ss} Se={se} Ah={ah} Al={al}"
            ));
        }
        for &ci in &comps {
            let bits = &mut src.components[ci].coef_bits;
            if !dc_band && bits[0] < 0 {
                return Err("warning: inconsistent progression sequence (AC before DC)".into());
            }
            for (k, bit) in bits.iter_mut().enumerate().take(se + 1).skip(ss) {
                if ah != (*bit).max(0) as u32 {
                    return Err(format!(
                        "warning: inconsistent progression sequence at coefficient {k}"
                    ));
                }
                *bit = al as i32;
            }
        }
    } else if ss != 0 || se != 63 || ah != 0 || al != 0 {
        return Err("warning: invalid SOS parameters for sequential JPEG".into());
    }
    Ok(ScanSpecWithTables {
        spec: ScanSpec {
            comps,
            ss,
            se,
            ah,
            al,
        },
        tables,
    })
}

struct ScanSpecWithTables {
    spec: ScanSpec,
    tables: Vec<(usize, usize)>,
}

#[allow(clippy::too_many_arguments)]
fn decode_scan(
    data: &[u8],
    pos: &mut usize,
    src: &mut Source,
    scan: &ScanSpecWithTables,
    progressive: bool,
    restart_interval: usize,
    dc_tables: &[Option<Huffman>; 4],
    ac_tables: &[Option<Huffman>; 4],
) -> Result<(), String> {
    let spec = &scan.spec;
    let missing =
        |kind: &str, i: usize| format!("Huffman table 0x{i:02x} ({kind}) was not defined");
    // Only the tables this scan type reads must exist (jdhuff/jdphuff start_pass).
    let needs_dc = spec.ss == 0 && spec.ah == 0;
    let needs_ac = !progressive || spec.ss != 0;
    let mut dc: Vec<Option<&Huffman>> = Vec::new();
    let mut ac: Vec<Option<&Huffman>> = Vec::new();
    for &(td, ta) in &scan.tables {
        dc.push(if needs_dc {
            Some(
                dc_tables
                    .get(td)
                    .and_then(Option::as_ref)
                    .ok_or_else(|| missing("DC", td))?,
            )
        } else {
            None
        });
        ac.push(if needs_ac {
            Some(
                ac_tables
                    .get(ta)
                    .and_then(Option::as_ref)
                    .ok_or_else(|| missing("AC", ta))?,
            )
        } else {
            None
        });
    }

    // MCU walk, as jdcoefct.c consume_data lays it out.
    let interleaved = spec.comps.len() > 1;
    let (mcus_x, mcus_y) = if interleaved {
        (
            src.width.div_ceil(8 * src.max_h),
            src.height.div_ceil(8 * src.max_v),
        )
    } else {
        let c = &src.components[spec.comps[0]];
        (c.width_in_blocks, c.height_in_blocks)
    };
    let mut bits = Bits {
        data,
        pos: *pos,
        acc: 0,
        nbits: 0,
        real: 0,
        hit_marker: false,
    };
    let mut last_dc = [0i32; 4];
    let mut eobrun = 0u32;
    let mut restarts_left = restart_interval;
    let mut next_restart = 0u8;

    for my in 0..mcus_y {
        for mx in 0..mcus_x {
            if restart_interval > 0 {
                if restarts_left == 0 {
                    // jdhuff.c process_restart: discard bits, read the RSTn.
                    bits.reset()?;
                    let mut p = bits.pos;
                    let marker = next_marker(data, &mut p)?;
                    if marker != 0xD0 + next_restart {
                        return Err(format!(
                            "corrupt JPEG data: found marker 0x{marker:02x} instead of RST{next_restart}"
                        ));
                    }
                    bits.pos = p;
                    next_restart = (next_restart + 1) & 7;
                    last_dc = [0; 4];
                    eobrun = 0;
                    restarts_left = restart_interval;
                }
                restarts_left -= 1;
            }
            for (si, &ci) in spec.comps.iter().enumerate() {
                let comp = &mut src.components[ci];
                let (bw, bh) = if interleaved {
                    (comp.h, comp.v)
                } else {
                    (1, 1)
                };
                for yi in 0..bh {
                    for xi in 0..bw {
                        let (row, col) = if interleaved {
                            (my * comp.v + yi, mx * comp.h + xi)
                        } else {
                            (my, mx)
                        };
                        let index = row * comp.stride + col;
                        let block = &mut comp.blocks[index];
                        if !progressive {
                            decode_sequential(
                                &mut bits,
                                block,
                                dc[si].unwrap(),
                                ac[si].unwrap(),
                                &mut last_dc[si],
                            )?;
                        } else if spec.ss == 0 {
                            if spec.ah == 0 {
                                let s = bits.decode(dc[si].unwrap())?;
                                let diff = extend(bits.get(u32::from(s))?, u32::from(s));
                                last_dc[si] = last_dc[si].wrapping_add(diff);
                                block[0] = (last_dc[si] << spec.al) as i16;
                            } else if bits.get(1)? != 0 {
                                block[0] |= (1i32 << spec.al) as i16;
                            }
                        } else if spec.ah == 0 {
                            decode_ac_first(&mut bits, block, ac[si].unwrap(), spec, &mut eobrun)?;
                        } else {
                            decode_ac_refine(&mut bits, block, ac[si].unwrap(), spec, &mut eobrun)?;
                        }
                    }
                }
            }
        }
    }
    bits.reset()?;
    *pos = bits.pos;
    Ok(())
}

fn decode_sequential(
    bits: &mut Bits,
    block: &mut Block,
    dc: &Huffman,
    ac: &Huffman,
    last_dc: &mut i32,
) -> Result<(), String> {
    let s = bits.decode(dc)?;
    let diff = extend(bits.get(u32::from(s))?, u32::from(s));
    *last_dc = last_dc.wrapping_add(diff);
    block[0] = *last_dc as i16;
    let mut k = 1usize;
    while k < 64 {
        let rs = bits.decode(ac)?;
        let (r, s) = (usize::from(rs >> 4), u32::from(rs & 15));
        if s != 0 {
            k += r;
            let v = extend(bits.get(s)?, s);
            block[NATURAL[k]] = v as i16;
        } else if r == 15 {
            k += 15;
        } else {
            break;
        }
        k += 1;
    }
    Ok(())
}

fn decode_ac_first(
    bits: &mut Bits,
    block: &mut Block,
    ac: &Huffman,
    spec: &ScanSpec,
    eobrun: &mut u32,
) -> Result<(), String> {
    if *eobrun > 0 {
        *eobrun -= 1;
        return Ok(());
    }
    let mut k = spec.ss;
    while k <= spec.se {
        let rs = bits.decode(ac)?;
        let (r, s) = (u32::from(rs >> 4), u32::from(rs & 15));
        if s != 0 {
            k += r as usize;
            let v = extend(bits.get(s)?, s);
            block[NATURAL[k]] = (v << spec.al) as i16;
        } else if r == 15 {
            k += 15;
        } else {
            *eobrun = 1 << r;
            if r != 0 {
                *eobrun += bits.get(r)?;
            }
            *eobrun -= 1;
            break;
        }
        k += 1;
    }
    Ok(())
}

// jdphuff.c decode_mcu_AC_refine, without the suspension bookkeeping.
fn decode_ac_refine(
    bits: &mut Bits,
    block: &mut Block,
    ac: &Huffman,
    spec: &ScanSpec,
    eobrun: &mut u32,
) -> Result<(), String> {
    let p1 = (1i32 << spec.al) as i16;
    let m1 = (-1i32 << spec.al) as i16;
    let refine = |bits: &mut Bits, coef: &mut i16| -> Result<(), String> {
        if bits.get(1)? != 0 && (*coef & p1) == 0 {
            *coef = if *coef >= 0 {
                coef.wrapping_add(p1)
            } else {
                coef.wrapping_add(m1)
            };
        }
        Ok(())
    };
    let mut k = spec.ss;
    if *eobrun == 0 {
        while k <= spec.se {
            let rs = bits.decode(ac)?;
            let mut r = i32::from(rs >> 4);
            let s = rs & 15;
            let mut value = 0i16;
            if s != 0 {
                if s != 1 {
                    return Err("corrupt JPEG data: bad Huffman code".into());
                }
                value = if bits.get(1)? != 0 { p1 } else { m1 };
            } else if r != 15 {
                *eobrun = 1 << r;
                if r != 0 {
                    *eobrun += bits.get(r as u32)?;
                }
                break;
            }
            loop {
                let coef = &mut block[NATURAL[k]];
                if *coef != 0 {
                    refine(bits, coef)?;
                } else {
                    r -= 1;
                    if r < 0 {
                        break;
                    }
                }
                k += 1;
                if k > spec.se {
                    break;
                }
            }
            if value != 0 {
                block[NATURAL[k]] = value;
            }
            k += 1;
        }
    }
    if *eobrun > 0 {
        while k <= spec.se {
            let coef = &mut block[NATURAL[k]];
            if *coef != 0 {
                refine(bits, coef)?;
            }
            k += 1;
        }
        *eobrun -= 1;
    }
    Ok(())
}
