// The write half of `jpegtran -copy all -progressive` from mozjpeg 4.1.5:
// jpeg_write_coefficients under the JCP_MAX_COMPRESSION profile, which turns on
// optimize_coding and optimize_scans. Each of the 64 candidate scans
// jpeg_search_progression lists (23 for grayscale) is Huffman-optimized and
// written to its own buffer, select_scans keeps the cheapest successive-
// approximation depth and frequency split, and copy_buffer splices the winners
// together. File:line references are to the mozjpeg-4.1.5 tarball.
//
// Every routine keeps libjpeg's arithmetic, tie-breaks and output order, since
// the oracle is byte equality with the C binary rather than a smaller file.

use super::decode::{Block, Source, NATURAL};

const MAX_CORR_BITS: usize = 1000; // jcphuff.c:110
const MAX_COEF_BITS: u32 = 10;

#[derive(Clone, Copy)]
struct Scan {
    comps: [usize; 3],
    n: usize,
    ss: usize,
    se: usize,
    ah: u32,
    al: u32,
}

impl Scan {
    fn one(ci: usize, ss: usize, se: usize, ah: u32, al: u32) -> Self {
        Scan {
            comps: [ci, 0, 0],
            n: 1,
            ss,
            se,
            ah,
            al,
        }
    }
    fn components(&self) -> &[usize] {
        &self.comps[..self.n]
    }
}

// jcparam.c:725 jpeg_search_progression with dc_scan_opt_mode 0.
fn search_script(ncomps: usize) -> Vec<Scan> {
    const SPLITS: [usize; 5] = [2, 8, 5, 12, 18];
    let mut s = Vec::with_capacity(64);
    s.push(Scan {
        comps: [0, 1, 2],
        n: ncomps,
        ss: 0,
        se: 0,
        ah: 0,
        al: 0,
    });
    s.push(Scan::one(0, 1, 8, 0, 0));
    s.push(Scan::one(0, 9, 63, 0, 0));
    for al in 0..3 {
        s.push(Scan::one(0, 1, 63, al + 1, al));
        s.push(Scan::one(0, 1, 8, 0, al + 1));
        s.push(Scan::one(0, 9, 63, 0, al + 1));
    }
    s.push(Scan::one(0, 1, 63, 0, 0));
    for split in SPLITS {
        s.push(Scan::one(0, 1, split, 0, 0));
        s.push(Scan::one(0, split + 1, 63, 0, 0));
    }
    if ncomps == 3 {
        s.push(Scan {
            comps: [1, 2, 0],
            n: 2,
            ss: 0,
            se: 0,
            ah: 0,
            al: 0,
        });
        s.push(Scan::one(1, 0, 0, 0, 0));
        s.push(Scan::one(2, 0, 0, 0, 0));
        s.push(Scan::one(1, 1, 8, 0, 0));
        s.push(Scan::one(1, 9, 63, 0, 0));
        s.push(Scan::one(2, 1, 8, 0, 0));
        s.push(Scan::one(2, 9, 63, 0, 0));
        for al in 0..2 {
            s.push(Scan::one(1, 1, 63, al + 1, al));
            s.push(Scan::one(2, 1, 63, al + 1, al));
            s.push(Scan::one(1, 1, 8, 0, al + 1));
            s.push(Scan::one(1, 9, 63, 0, al + 1));
            s.push(Scan::one(2, 1, 8, 0, al + 1));
            s.push(Scan::one(2, 9, 63, 0, al + 1));
        }
        s.push(Scan::one(1, 1, 63, 0, 0));
        s.push(Scan::one(2, 1, 63, 0, 0));
        for split in SPLITS {
            s.push(Scan::one(1, 1, split, 0, 0));
            s.push(Scan::one(1, split + 1, 63, 0, 0));
            s.push(Scan::one(2, 1, split, 0, 0));
            s.push(Scan::one(2, split + 1, 63, 0, 0));
        }
    }
    s
}

// Constants of the search, from jpeg_search_progression.
const NUM_SCANS_LUMA: usize = 23;
const LUMA_FREQ_SPLIT_START: usize = 1 + 3 * 3 + 2; // num_scans_luma_dc + 3 * Al_max_luma + 2
const CHROMA_DC_START: usize = NUM_SCANS_LUMA;
const CHROMA_FREQ_SPLIT_START: usize = NUM_SCANS_LUMA + 3 + (6 * 2 + 4);

#[derive(Clone)]
struct HuffTable {
    bits: [u8; 17],
    values: Vec<u8>,
    sent: bool,
}

// jchuff.c jpeg_gen_optimal_table, including its tie-break toward the larger
// symbol and the pseudo-symbol 256.
fn gen_optimal_table(freq: &mut [i64; 257]) -> Result<HuffTable, String> {
    const MAX_CLEN: usize = 32;
    let mut bits = [0u8; MAX_CLEN + 1];
    let mut codesize = [0usize; 257];
    let mut others = [-1i32; 257];
    freq[256] = 1;
    loop {
        let mut c1 = -1i32;
        let mut v = 1_000_000_000i64;
        for (i, &f) in freq.iter().enumerate() {
            if f != 0 && f <= v {
                v = f;
                c1 = i as i32;
            }
        }
        let mut c2 = -1i32;
        v = 1_000_000_000i64;
        for (i, &f) in freq.iter().enumerate() {
            if f != 0 && f <= v && i as i32 != c1 {
                v = f;
                c2 = i as i32;
            }
        }
        if c2 < 0 {
            break;
        }
        let (mut a, mut b) = (c1 as usize, c2 as usize);
        freq[a] += freq[b];
        freq[b] = 0;
        codesize[a] += 1;
        while others[a] >= 0 {
            a = others[a] as usize;
            codesize[a] += 1;
        }
        others[a] = b as i32;
        codesize[b] += 1;
        while others[b] >= 0 {
            b = others[b] as usize;
            codesize[b] += 1;
        }
    }
    for &size in &codesize {
        if size != 0 {
            if size > MAX_CLEN {
                return Err("Huffman code size table overflow".into());
            }
            bits[size] += 1;
        }
    }
    let mut i = MAX_CLEN;
    while i > 16 {
        while bits[i] > 0 {
            let mut j = i - 2;
            while bits[j] == 0 {
                j -= 1;
            }
            bits[i] -= 2;
            bits[i - 1] += 1;
            bits[j + 1] += 2;
            bits[j] -= 1;
        }
        i -= 1;
    }
    while bits[i] == 0 {
        i -= 1;
    }
    bits[i] -= 1;
    let mut values = Vec::with_capacity(256);
    for len in 1..=MAX_CLEN {
        for (symbol, &size) in codesize.iter().enumerate().take(256) {
            if size == len {
                values.push(symbol as u8);
            }
        }
    }
    let mut out = [0u8; 17];
    out.copy_from_slice(&bits[..17]);
    let count: usize = out.iter().map(|&b| usize::from(b)).sum();
    values.truncate(count);
    Ok(HuffTable {
        bits: out,
        values,
        sent: false,
    })
}

struct Derived {
    code: [u32; 256],
    size: [u8; 256],
}

// jchuff.c jpeg_make_c_derived_tbl.
fn derive(table: &HuffTable, is_dc: bool) -> Result<Derived, String> {
    let mut huffsize = Vec::with_capacity(257);
    for (l, &count) in table.bits.iter().enumerate().skip(1) {
        for _ in 0..count {
            huffsize.push(l as u8);
        }
    }
    let mut huffcode = Vec::with_capacity(huffsize.len());
    let mut code = 0u32;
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
    let mut derived = Derived {
        code: [0; 256],
        size: [0; 256],
    };
    let max_symbol = if is_dc { 15 } else { 255 };
    for (p, &symbol) in table.values.iter().enumerate() {
        let s = usize::from(symbol);
        if s > max_symbol || derived.size[s] != 0 {
            return Err("bogus Huffman table definition".into());
        }
        derived.code[s] = huffcode[p];
        derived.size[s] = huffsize[p];
    }
    Ok(derived)
}

/// jcphuff.c's phuff_entropy_encoder for one pass over one scan.
struct Entropy {
    gather: bool,
    out: Vec<u8>,
    put_buffer: u64,
    put_bits: u32,
    last_dc: [i32; 4],
    ac_tbl: usize,
    eobrun: u32,
    be: usize,
    bit_buffer: Vec<u8>,
    counts: [[i64; 257]; 2],
    derived: [Option<Derived>; 2],
}

fn nbits(value: u32) -> u32 {
    32 - value.leading_zeros()
}

impl Entropy {
    fn emit_byte(&mut self, byte: u8) {
        self.out.push(byte);
    }

    // jcphuff.c emit_bits: a size of 0 is a missing code even when counting.
    fn emit_bits(&mut self, code: u32, size: u32) -> Result<(), String> {
        if size == 0 {
            return Err("missing Huffman code table entry".into());
        }
        if self.gather {
            return Ok(());
        }
        let mut put_buffer = u64::from(code) & ((1u64 << size) - 1);
        let put_bits = self.put_bits + size;
        put_buffer <<= 24 - put_bits;
        put_buffer |= self.put_buffer;
        let mut put_bits = put_bits;
        while put_bits >= 8 {
            let c = ((put_buffer >> 16) & 0xFF) as u8;
            self.emit_byte(c);
            if c == 0xFF {
                self.emit_byte(0);
            }
            put_buffer <<= 8;
            put_bits -= 8;
        }
        self.put_buffer = put_buffer;
        self.put_bits = put_bits;
        Ok(())
    }

    fn flush_bits(&mut self) -> Result<(), String> {
        self.emit_bits(0x7F, 7)?;
        self.put_buffer = 0;
        self.put_bits = 0;
        Ok(())
    }

    fn emit_symbol(&mut self, tbl: usize, symbol: usize) -> Result<(), String> {
        if self.gather {
            self.counts[tbl][symbol] += 1;
            Ok(())
        } else {
            let d = self.derived[tbl]
                .as_ref()
                .ok_or("missing Huffman code table")?;
            let (code, size) = (d.code[symbol], u32::from(d.size[symbol]));
            self.emit_bits(code, size)
        }
    }

    fn emit_buffered_bits(&mut self, start: usize, count: usize) -> Result<(), String> {
        if self.gather {
            return Ok(());
        }
        for i in start..start + count {
            let bit = u32::from(self.bit_buffer[i]);
            self.emit_bits(bit, 1)?;
        }
        Ok(())
    }

    fn emit_eobrun(&mut self) -> Result<(), String> {
        if self.eobrun > 0 {
            let n = nbits(self.eobrun) - 1;
            if n > 14 {
                return Err("missing Huffman code table entry".into());
            }
            self.emit_symbol(self.ac_tbl, (n << 4) as usize)?;
            if n != 0 {
                self.emit_bits(self.eobrun, n)?;
            }
            self.eobrun = 0;
            let be = self.be;
            self.emit_buffered_bits(0, be)?;
            self.be = 0;
        }
        Ok(())
    }

    fn dc_first(
        &mut self,
        blocks: &[(usize, i16)],
        dc_tbls: &[usize],
        al: u32,
    ) -> Result<(), String> {
        for &(ci, dc) in blocks {
            let shifted = i32::from(dc) >> al;
            let mut temp = shifted - self.last_dc[ci];
            self.last_dc[ci] = shifted;
            let sign = temp >> 31;
            temp ^= sign;
            temp -= sign;
            let temp2 = temp ^ sign;
            let n = nbits(temp as u32);
            if n > MAX_COEF_BITS + 1 {
                return Err("DCT coefficient out of range".into());
            }
            self.emit_symbol(dc_tbls[ci], n as usize)?;
            if n != 0 {
                self.emit_bits(temp2 as u32, n)?;
            }
        }
        Ok(())
    }

    fn dc_refine(&mut self, blocks: &[(usize, i16)], al: u32) -> Result<(), String> {
        for &(_, dc) in blocks {
            self.emit_bits((i32::from(dc) >> al) as u32, 1)?;
        }
        Ok(())
    }

    fn ac_first(&mut self, block: &Block, ss: usize, se: usize, al: u32) -> Result<(), String> {
        let sl = se - ss + 1;
        let mut values = [0u32; 64];
        let mut codes = [0u32; 64];
        // Bit k set when coefficient k survives the shift: the loop below
        // visits only those, as libjpeg-turbo's zerobits mask does.
        let mut nonzero = 0u64;
        for k in 0..sl {
            let coef = i32::from(block[NATURAL[ss + k]]);
            if coef == 0 {
                continue;
            }
            let sign = coef >> 31;
            let abs = ((coef ^ sign) - sign) >> al;
            if abs == 0 {
                continue;
            }
            values[k] = abs as u32;
            codes[k] = (sign ^ abs) as u32;
            nonzero |= 1 << k;
        }
        if nonzero != 0 && self.eobrun > 0 {
            self.emit_eobrun()?;
        }
        let mut pos = 0usize;
        while nonzero != 0 {
            let k = nonzero.trailing_zeros() as usize;
            nonzero &= nonzero - 1;
            let mut r = k - pos;
            while r > 15 {
                self.emit_symbol(self.ac_tbl, 0xF0)?;
                r -= 16;
            }
            let n = nbits(values[k]);
            if n > MAX_COEF_BITS {
                return Err("DCT coefficient out of range".into());
            }
            self.emit_symbol(self.ac_tbl, (r << 4) + n as usize)?;
            self.emit_bits(codes[k], n)?;
            pos = k + 1;
        }
        if pos < sl {
            self.eobrun += 1;
            if self.eobrun == 0x7FFF {
                self.emit_eobrun()?;
            }
        }
        Ok(())
    }

    // jcphuff.c encode_mcu_AC_refine. `br_start` plays BR_buffer: new
    // correction bits append after the BE already buffered, until an emitted
    // symbol flushes those and the buffer restarts at 0.
    fn ac_refine(&mut self, block: &Block, ss: usize, se: usize, al: u32) -> Result<(), String> {
        let sl = se - ss + 1;
        let mut absvalues = [0u32; 64];
        let mut positive = [false; 64];
        let mut nonzero = 0u64;
        let mut eob = 0usize;
        for k in 0..sl {
            let coef = i32::from(block[NATURAL[ss + k]]);
            let sign = coef >> 31;
            let abs = ((coef ^ sign) - sign) >> al;
            if abs != 0 {
                positive[k] = sign == 0;
                nonzero |= 1 << k;
            }
            absvalues[k] = abs as u32;
            if abs == 1 {
                eob = k;
            }
        }
        let mut r = 0usize;
        let mut br = 0usize;
        let mut br_start = self.be;
        let mut pos = 0usize;
        while nonzero != 0 {
            let k = nonzero.trailing_zeros() as usize;
            nonzero &= nonzero - 1;
            r += k - pos;
            pos = k;
            while r > 15 && pos <= eob {
                self.emit_eobrun()?;
                self.emit_symbol(self.ac_tbl, 0xF0)?;
                r -= 16;
                self.emit_buffered_bits(br_start, br)?;
                br_start = 0;
                br = 0;
            }
            let temp = absvalues[pos];
            pos += 1;
            if temp > 1 {
                self.bit_buffer[br_start + br] = (temp & 1) as u8;
                br += 1;
                continue;
            }
            self.emit_eobrun()?;
            self.emit_symbol(self.ac_tbl, (r << 4) + 1)?;
            self.emit_bits(u32::from(positive[k]), 1)?;
            self.emit_buffered_bits(br_start, br)?;
            br_start = 0;
            br = 0;
            r = 0;
        }
        r |= sl - pos;
        if r > 0 || br > 0 {
            self.eobrun += 1;
            self.be += br;
            if self.eobrun == 0x7FFF || self.be > MAX_CORR_BITS - 64 + 1 {
                self.emit_eobrun()?;
            }
        }
        Ok(())
    }
}

/// Persistent compressor state across scans: the Huffman tables (which carry
/// their sent_table flag between the frame and scan headers) and the
/// component table assignments jpeg_set_colorspace made.
struct Writer<'a> {
    src: &'a Source,
    dc_tbl_no: Vec<usize>,
    ac_tbl_no: Vec<usize>,
    dc_tables: [Option<HuffTable>; 2],
    ac_tables: [Option<HuffTable>; 2],
}

impl<'a> Writer<'a> {
    fn new(src: &'a Source) -> Self {
        // jcparam.c jpeg_set_colorspace: tables 0 for luma, 1 for chroma.
        let tables: Vec<usize> = (0..src.components.len())
            .map(|ci| usize::from(ci > 0))
            .collect();
        Writer {
            src,
            dc_tbl_no: tables.clone(),
            ac_tbl_no: tables,
            dc_tables: [None, None],
            ac_tables: [None, None],
        }
    }

    /// One pass over a scan's MCUs in jctrans.c compress_output order.
    fn run_pass(&self, scan: &Scan, entropy: &mut Entropy) -> Result<(), String> {
        let src = self.src;
        let comps = scan.components();
        let dc_scan = scan.ss == 0;
        if scan.n == 1 {
            let c = &src.components[comps[0]];
            for row in 0..c.height_in_blocks {
                for col in 0..c.width_in_blocks {
                    let block = c.block(row, col);
                    if dc_scan {
                        let mcu = [(0usize, block[0])];
                        if scan.ah == 0 {
                            entropy.dc_first(&mcu, &[self.dc_tbl_no[comps[0]]], scan.al)?;
                        } else {
                            entropy.dc_refine(&mcu, scan.al)?;
                        }
                    } else if scan.ah == 0 {
                        entropy.ac_first(block, scan.ss, scan.se, scan.al)?;
                    } else {
                        entropy.ac_refine(block, scan.ss, scan.se, scan.al)?;
                    }
                }
            }
            return Ok(());
        }
        // Interleaved scans are DC-only in a progressive file. Blocks past a
        // component's edge are jctrans.c's dummy blocks: DC copied from the
        // previous block in the MCU.
        let mcus_x = src.width.div_ceil(8 * src.max_h);
        let mcus_y = src.height.div_ceil(8 * src.max_v);
        let dc_tbls: Vec<usize> = comps.iter().map(|&ci| self.dc_tbl_no[ci]).collect();
        let mut mcu: Vec<(usize, i16)> = Vec::with_capacity(10);
        for my in 0..mcus_y {
            for mx in 0..mcus_x {
                mcu.clear();
                let mut prev = 0i16;
                for (si, &ci) in comps.iter().enumerate() {
                    let c = &src.components[ci];
                    for yi in 0..c.v {
                        for xi in 0..c.h {
                            let (row, col) = (my * c.v + yi, mx * c.h + xi);
                            let dc = if row < c.height_in_blocks && col < c.width_in_blocks {
                                c.block(row, col)[0]
                            } else {
                                prev
                            };
                            prev = dc;
                            mcu.push((si, dc));
                        }
                    }
                }
                if scan.ah == 0 {
                    entropy.dc_first(&mcu, &dc_tbls, scan.al)?;
                } else {
                    entropy.dc_refine(&mcu, scan.al)?;
                }
            }
        }
        Ok(())
    }

    fn scan_tables(&self, scan: &Scan) -> Vec<usize> {
        let comps = scan.components();
        if scan.ss == 0 {
            comps.iter().map(|&ci| self.dc_tbl_no[ci]).collect()
        } else {
            comps.iter().map(|&ci| self.ac_tbl_no[ci]).collect()
        }
    }

    fn new_entropy(&self, scan: &Scan, gather: bool) -> Entropy {
        Entropy {
            gather,
            out: Vec::new(),
            put_buffer: 0,
            put_bits: 0,
            last_dc: [0; 4],
            ac_tbl: self.ac_tbl_no[scan.comps[0]],
            eobrun: 0,
            be: 0,
            bit_buffer: vec![0; MAX_CORR_BITS],
            counts: [[0; 257]; 2],
            derived: [None, None],
        }
    }

    /// huff_opt_pass then output_pass for one scan; returns the bytes the
    /// output pass wrote into its scan buffer (frame header included for scan
    /// 0, then DHT, SOS and the entropy-coded data).
    fn encode_scan(&mut self, scan: &Scan, first: bool) -> Result<Vec<u8>, String> {
        let is_dc = scan.ss == 0;
        let tables = self.scan_tables(scan);
        // A DC refinement scan needs no table and skips the optimization pass
        // (jcmaster.c:503).
        if !(is_dc && scan.ah != 0) {
            let mut gather = self.new_entropy(scan, true);
            self.run_pass(scan, &mut gather)?;
            gather.emit_eobrun()?;
            let mut done = [false; 2];
            for &tbl in &tables {
                if !done[tbl] {
                    let table = gen_optimal_table(&mut gather.counts[tbl])?;
                    if is_dc {
                        self.dc_tables[tbl] = Some(table);
                    } else {
                        self.ac_tables[tbl] = Some(table);
                    }
                    done[tbl] = true;
                }
            }
        }

        let mut out = Vec::new();
        if first {
            self.write_frame_header(&mut out)?;
        }
        self.write_scan_header(scan, &mut out)?;
        let mut entropy = self.new_entropy(scan, false);
        if !(is_dc && scan.ah != 0) {
            for &tbl in &tables {
                let table = if is_dc {
                    &self.dc_tables[tbl]
                } else {
                    &self.ac_tables[tbl]
                };
                let table = table.as_ref().ok_or("missing Huffman code table")?;
                entropy.derived[tbl] = Some(derive(table, is_dc)?);
            }
        }
        entropy.out = out;
        self.run_pass(scan, &mut entropy)?;
        entropy.emit_eobrun()?;
        entropy.flush_bits()?;
        Ok(entropy.out)
    }

    // jcmarker.c write_frame_header via emit_multi_dqt, then SOF2.
    fn write_frame_header(&self, out: &mut Vec<u8>) -> Result<(), String> {
        let src = self.src;
        let tables: Result<Vec<[u16; 64]>, String> = src
            .components
            .iter()
            .map(|c| {
                src.quant[c.tq]
                    .ok_or_else(|| format!("quantization table 0x{:02x} was not defined", c.tq))
            })
            .collect();
        let tables = tables?;
        let prec: Vec<usize> = tables
            .iter()
            .map(|t| usize::from(t.iter().any(|&q| q > 255)))
            .collect();
        let mut seen = [false; 4];
        let mut size = 2usize;
        for (ci, c) in src.components.iter().enumerate() {
            if !seen[c.tq] {
                size += 64 * (prec[ci] + 1) + 1;
                seen[c.tq] = true;
            }
        }
        out.extend_from_slice(&[0xFF, 0xDB]);
        out.extend_from_slice(&(size as u16).to_be_bytes());
        let mut sent = [false; 4];
        for (ci, c) in src.components.iter().enumerate() {
            if sent[c.tq] {
                continue;
            }
            out.push(c.tq as u8 + ((prec[ci] as u8) << 4));
            for &natural in &NATURAL[..64] {
                let q = tables[ci][natural];
                if prec[ci] != 0 {
                    out.push((q >> 8) as u8);
                }
                out.push((q & 0xFF) as u8);
            }
            sent[c.tq] = true;
        }
        let n = src.components.len();
        out.extend_from_slice(&[0xFF, 0xC2]);
        out.extend_from_slice(&((3 * n + 8) as u16).to_be_bytes());
        out.push(8);
        out.extend_from_slice(&(src.height as u16).to_be_bytes());
        out.extend_from_slice(&(src.width as u16).to_be_bytes());
        out.push(n as u8);
        for c in &src.components {
            out.push(c.id);
            // transupp.c jtransform_adjust_parameters forces a one-component
            // destination to 1x1 sampling.
            out.push(if n == 1 {
                0x11
            } else {
                ((c.h << 4) + c.v) as u8
            });
            out.push(c.tq as u8);
        }
        Ok(())
    }

    // jcmarker.c write_scan_header: emit_multi_dht (one DHT for every unsent
    // table the scan uses, indexed by position in the scan), then SOS.
    fn write_scan_header(&mut self, scan: &Scan, out: &mut Vec<u8>) -> Result<(), String> {
        let comps = scan.components();
        let wants_dc = scan.ss == 0 && scan.ah == 0;
        let wants_ac = scan.se != 0;
        let mut length = 2usize;
        let mut dc_seen: [Option<usize>; 4] = [None; 4];
        let mut ac_seen: [Option<usize>; 4] = [None; 4];
        let mut dc_lens = [0usize; 4];
        let mut ac_lens = [0usize; 4];
        for (i, &ci) in comps.iter().enumerate() {
            if wants_dc {
                let tbl = self.dc_tbl_no[ci];
                let table = self.dc_tables[tbl]
                    .as_ref()
                    .ok_or("missing DC Huffman table")?;
                if table.sent || dc_seen.contains(&Some(tbl)) {
                    continue;
                }
                dc_seen[i] = Some(tbl);
                dc_lens[i] = table.bits[1..].iter().map(|&b| usize::from(b)).sum();
                length += dc_lens[i] + 17;
            }
            if wants_ac {
                let tbl = self.ac_tbl_no[ci];
                let table = self.ac_tables[tbl]
                    .as_ref()
                    .ok_or("missing AC Huffman table")?;
                if table.sent || ac_seen.contains(&Some(tbl)) {
                    continue;
                }
                ac_seen[i] = Some(tbl);
                ac_lens[i] = table.bits[1..].iter().map(|&b| usize::from(b)).sum();
                length += ac_lens[i] + 17;
            }
        }
        if length > 65535 {
            return Err("DHT segment too long".into());
        }
        out.extend_from_slice(&[0xFF, 0xC4]);
        out.extend_from_slice(&(length as u16).to_be_bytes());
        for (i, &ci) in comps.iter().enumerate() {
            if wants_dc {
                let tbl = self.dc_tbl_no[ci];
                if let Some(table) = self.dc_tables[tbl].as_mut() {
                    if !table.sent {
                        out.push(tbl as u8);
                        out.extend_from_slice(&table.bits[1..]);
                        out.extend_from_slice(&table.values[..dc_lens[i]]);
                        table.sent = true;
                    }
                }
            }
            if wants_ac {
                let tbl = self.ac_tbl_no[ci];
                if let Some(table) = self.ac_tables[tbl].as_mut() {
                    if !table.sent {
                        out.push(0x10 + tbl as u8);
                        out.extend_from_slice(&table.bits[1..]);
                        out.extend_from_slice(&table.values[..ac_lens[i]]);
                        table.sent = true;
                    }
                }
            }
        }
        out.extend_from_slice(&[0xFF, 0xDA]);
        out.extend_from_slice(&((2 * scan.n + 6) as u16).to_be_bytes());
        out.push(scan.n as u8);
        for &ci in comps {
            out.push(self.src.components[ci].id);
            let td = if wants_dc { self.dc_tbl_no[ci] } else { 0 };
            let ta = if wants_ac { self.ac_tbl_no[ci] } else { 0 };
            out.push(((td << 4) + ta) as u8);
        }
        out.push(scan.ss as u8);
        out.push(scan.se as u8);
        out.push(((scan.ah << 4) + scan.al) as u8);
        Ok(())
    }
}

/// jcmaster.c select_scans state.
struct Search {
    sizes: Vec<u64>,
    buffers: Vec<Option<Vec<u8>>>,
    best_cost: u64,
    best_al_luma: u32,
    best_al_chroma: u32,
    best_freq_luma: usize,
    best_freq_chroma: usize,
}

impl Search {
    /// Called after scan `next - 1` finishes; may move `scan_number` forward
    /// (the caller then advances it by one, as finish_pass_master does).
    /// Returns the output order once the last scan is reached.
    fn select(
        &mut self,
        next: usize,
        scan_number: &mut usize,
        nscans: usize,
    ) -> Option<Vec<usize>> {
        let s = &self.sizes;
        if next > 1 && next <= LUMA_FREQ_SPLIT_START {
            if (next - 1) % 3 == 2 {
                let al = ((next - 1) / 3) as u32;
                let mut cost = s[next - 2] + s[next - 1];
                for i in 0..al as usize {
                    cost += s[3 + 3 * i];
                }
                if al == 0 || cost < self.best_cost {
                    self.best_cost = cost;
                    self.best_al_luma = al;
                } else {
                    *scan_number = LUMA_FREQ_SPLIT_START - 1;
                }
            }
        } else if next > LUMA_FREQ_SPLIT_START && next <= NUM_SCANS_LUMA {
            if next == LUMA_FREQ_SPLIT_START + 1 {
                self.best_freq_luma = 0;
                self.best_cost = s[next - 1];
            } else if (next - LUMA_FREQ_SPLIT_START) % 2 == 1 {
                let idx = (next - LUMA_FREQ_SPLIT_START) >> 1;
                let cost = s[next - 2] + s[next - 1];
                if cost < self.best_cost {
                    self.best_cost = cost;
                    self.best_freq_luma = idx;
                }
                let best = self.best_freq_luma;
                if (idx == 2 && best == 0) || (idx == 3 && best != 2) || (idx == 4 && best != 4) {
                    *scan_number = NUM_SCANS_LUMA - 1;
                }
            }
        } else if nscans > NUM_SCANS_LUMA {
            // next == CHROMA_DC_START + 3 decides interleave_chroma_dc, which
            // dc_scan_opt_mode 0 never reads; those three trial scans are
            // skipped by the caller.
            let base = CHROMA_DC_START + 3;
            if next > base && next <= CHROMA_FREQ_SPLIT_START {
                if (next - base) % 6 == 4 {
                    let al = ((next - base) / 6) as u32;
                    let mut cost = s[next - 4] + s[next - 3] + s[next - 2] + s[next - 1];
                    for i in 0..al as usize {
                        cost += s[base + 4 + 6 * i] + s[base + 5 + 6 * i];
                    }
                    if al == 0 || cost < self.best_cost {
                        self.best_cost = cost;
                        self.best_al_chroma = al;
                    } else {
                        *scan_number = CHROMA_FREQ_SPLIT_START - 1;
                    }
                }
            } else if next > CHROMA_FREQ_SPLIT_START && next <= nscans {
                if next == CHROMA_FREQ_SPLIT_START + 2 {
                    self.best_freq_chroma = 0;
                    self.best_cost = s[next - 2] + s[next - 1];
                } else if (next - CHROMA_FREQ_SPLIT_START) % 4 == 2 {
                    let idx = (next - CHROMA_FREQ_SPLIT_START) >> 2;
                    let cost = s[next - 4] + s[next - 3] + s[next - 2] + s[next - 1];
                    if cost < self.best_cost {
                        self.best_cost = cost;
                        self.best_freq_chroma = idx;
                    }
                    let best = self.best_freq_chroma;
                    if (idx == 2 && best == 0) || (idx == 3 && best != 2) || (idx == 4 && best != 4)
                    {
                        *scan_number = nscans - 1;
                    }
                }
            }
        }
        if *scan_number != nscans - 1 {
            return None;
        }

        // The copy_buffer sequence.
        let chroma = nscans > NUM_SCANS_LUMA;
        let min_al = self.best_al_luma.min(self.best_al_chroma) as i64;
        let mut order = vec![0usize];
        if self.best_freq_luma == 0 {
            order.push(LUMA_FREQ_SPLIT_START);
        } else {
            let at = LUMA_FREQ_SPLIT_START + 2 * (self.best_freq_luma - 1);
            order.extend([at + 1, at + 2]);
        }
        let mut al = i64::from(self.best_al_luma) - 1;
        while al >= min_al {
            order.push(3 + 3 * al as usize);
            al -= 1;
        }
        let base = CHROMA_DC_START + 3;
        if chroma {
            if self.best_freq_chroma == 0 {
                order.extend([CHROMA_FREQ_SPLIT_START, CHROMA_FREQ_SPLIT_START + 1]);
            } else {
                let at = CHROMA_FREQ_SPLIT_START + 4 * (self.best_freq_chroma - 1);
                order.extend([at + 2, at + 3, at + 4, at + 5]);
            }
            let mut al = i64::from(self.best_al_chroma) - 1;
            while al >= min_al {
                order.extend([base + 6 * al as usize + 4, base + 6 * al as usize + 5]);
                al -= 1;
            }
        }
        let mut al = min_al - 1;
        while al >= 0 {
            order.push(3 + 3 * al as usize);
            if chroma {
                order.extend([base + 6 * al as usize + 4, base + 6 * al as usize + 5]);
            }
            al -= 1;
        }
        Some(order)
    }
}

pub(super) fn encode(src: &Source) -> Result<Vec<u8>, String> {
    let ncomps = src.components.len();
    let script = search_script(ncomps);
    let nscans = script.len();
    let mut writer = Writer::new(src);
    let mut search = Search {
        sizes: vec![0; nscans],
        buffers: vec![None; nscans],
        best_cost: 0,
        best_al_luma: 0,
        best_al_chroma: 0,
        best_freq_luma: 0,
        best_freq_chroma: 0,
    };

    let mut order = None;
    let mut scan_number = 0usize;
    while scan_number < nscans {
        if ncomps == 3 && (CHROMA_DC_START..CHROMA_DC_START + 3).contains(&scan_number) {
            scan_number += 1;
            continue;
        }
        let mut scan = script[scan_number];
        // select_scan_parameters (jcmaster.c:331): the frequency-split trials
        // run at the successive-approximation depth already chosen.
        if (LUMA_FREQ_SPLIT_START..NUM_SCANS_LUMA).contains(&scan_number) {
            scan.al = search.best_al_luma;
        }
        if (CHROMA_FREQ_SPLIT_START..nscans).contains(&scan_number) {
            scan.al = search.best_al_chroma;
        }
        let bytes = writer.encode_scan(&scan, scan_number == 0)?;
        search.sizes[scan_number] = bytes.len() as u64;
        search.buffers[scan_number] = Some(bytes);
        if let Some(o) = search.select(scan_number + 1, &mut scan_number, nscans) {
            order = Some(o);
        }
        scan_number += 1;
    }
    let order = order.ok_or("scan search ended without a selection")?;

    let mut out = Vec::new();
    out.extend_from_slice(&[0xFF, 0xD8]);
    // jcmarker.c emit_jfif_app0, with the fields jpeg_copy_critical_parameters
    // carried over (jctrans.c:156). transupp.c jtransform_adjust_parameters
    // suppresses it when the first saved marker is an Exif APP1.
    let exif_first =
        matches!(src.markers.first(), Some((0xE1, data)) if data.starts_with(b"Exif\0\0"));
    if !exif_first {
        let (major, minor, unit, x, y) = match &src.jfif {
            Some(j) => (j.major, j.minor, j.unit, j.x_density, j.y_density),
            None => (1, 1, 0, 1, 1),
        };
        out.extend_from_slice(&[
            0xFF, 0xE0, 0, 16, b'J', b'F', b'I', b'F', 0, major, minor, unit,
        ]);
        out.extend_from_slice(&x.to_be_bytes());
        out.extend_from_slice(&y.to_be_bytes());
        out.extend_from_slice(&[0, 0]);
    }
    // transupp.c jcopy_markers_execute: everything saved, minus a JFIF APP0
    // since the library just wrote its own.
    for (marker, data) in &src.markers {
        if !exif_first && *marker == 0xE0 && data.len() >= 5 && data.starts_with(b"JFIF\0") {
            continue;
        }
        if data.len() > 65533 {
            return Err("bogus marker length".into());
        }
        out.extend_from_slice(&[0xFF, *marker]);
        out.extend_from_slice(&((data.len() + 2) as u16).to_be_bytes());
        out.extend_from_slice(data);
    }
    for i in order {
        let buffer = search.buffers[i]
            .as_ref()
            .ok_or_else(|| format!("scan search selected scan {i}, which never ran"))?;
        out.extend_from_slice(buffer);
    }
    out.extend_from_slice(&[0xFF, 0xD9]);
    Ok(out)
}
