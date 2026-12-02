
import { json } from "express";
import { db } from "../../db.js";

/**
 * ============================================================================
 * HAPUS & EDIT ITEM FAKTUR PENJUALAN
 * ============================================================================
 * Aturan bisnis:
 *   - Hapus item  : stok barang dikembalikan, faktur & piutang dikurangi sebesar
 *                   nilai item, riwayat pembayaran piutang disinkronkan.
 *   - Edit item   : stok lama dikembalikan, stok baru dipotong (barang boleh
 *                   diganti). Piutang disesuaikan dengan SELISIH nilai item.
 *   - Semua perubahan stok dicatat ke stok_log (jenis PENYESUAIAN, referensi
 *     ke faktur + id_detail) di dalam transaksi yang sama.
 *   - Item yang sudah pernah diretur tidak boleh diubah/dihapus.
 *
 * Pengaman:
 *   - Urutan kunci SAMA di semua handler: header faktur -> detail -> barang
 *     (barang dikunci terurut) sehingga aman dari deadlock; kalau tetap terjadi
 *     deadlock, transaksi diulang otomatis (maks 3x).
 *   - Update stok memakai guard `stok_pcs + delta >= 0` (defense in depth).
 *   - Data item lama selalu dibaca dari DB, bukan dari kiriman FE.
 *   - err.message tidak pernah dikirim ke client.
 * ============================================================================
 */

// ---------------------------------------------------------------------------
// KONFIGURASI
// ---------------------------------------------------------------------------

// Samakan dengan nilai status yang dipakai modul lain (BAYAR_PIUTANG, laporan).
const STATUS_LUNAS = 'LUNAS';
const STATUS_PIUTANG = 'PIUTANG';

// false = tolak perubahan yang membuat nilai faktur < uang yang sudah dibayar.
// true  = sisa piutang dipaksa 0 (kelebihan bayar diabaikan).
const IZINKAN_KELEBIHAN_BAYAR = false;

// false = item terakhir tidak boleh dihapus (faktur harus dibatalkan/diretur).
const IZINKAN_HAPUS_ITEM_TERAKHIR = false;

const MAKS_JUMLAH = 1_000_000;
const MAKS_RUPIAH = 2_000_000_000;
const MAKS_PERCOBAAN_DEADLOCK = 3;

// ---------------------------------------------------------------------------
// HELPER UMUM
// ---------------------------------------------------------------------------

class BisnisError extends Error {
    constructor(status, message) {
        super(message);
        this.name = 'BisnisError';
        this.status = status;
    }
}
const tolak = (status, message) => new BisnisError(status, message);

const bersih = (v, maks) => {
    if (typeof v !== 'string') return null;
    // eslint-disable-next-line no-control-regex
    const s = v.replace(/[\u0000-\u001F\u007F]/g, '').trim();
    return s.length >= 1 && s.length <= maks ? s : null;
};

// Hanya bilangan bulat >= 0 (tolak 1e5, 1.5, -1, "abc", array, object)
const keInt = (v) => {
    if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 0 ? v : null;
    if (typeof v === 'string' && /^\d{1,15}$/.test(v.trim())) return Number(v.trim());
    return null;
};

const adalahObjek = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const rupiah = (n) => `Rp ${Number(n).toLocaleString('id-ID')}`;
const bulat2 = (n) => Math.round(n * 100) / 100;
const bulat4 = (n) => Math.round(n * 10000) / 10000;
const tidur = (ms) => new Promise((r) => setTimeout(r, ms));

const waktuSekarang = () =>
    new Intl.DateTimeFormat('sv-SE', {
        timeZone: 'Asia/Jakarta',
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit',
        hour12: false
    }).format(new Date()); // YYYY-MM-DD HH:mm:ss

// ---------------------------------------------------------------------------
// TRANSAKSI (begin/commit/rollback + retry deadlock di satu tempat)
// ---------------------------------------------------------------------------

async function denganTransaksi(kerja) {
    for (let percobaan = 1; ; percobaan++) {
        const conn = await db.getConnection();
        let ulang = false;
        try {
            await conn.beginTransaction();
            const hasil = await kerja(conn);
            await conn.commit();
            return hasil;
        } catch (err) {
            try { await conn.rollback(); } catch (_) { /* koneksi sudah putus */ }
            if (err?.code === 'ER_LOCK_DEADLOCK' && percobaan < MAKS_PERCOBAAN_DEADLOCK) {
                ulang = true;
            } else {
                throw err;
            }
        } finally {
            conn.release();
        }
        if (ulang) await tidur(50 * percobaan);
    }
}

function kirimError(res, err, label) {
    if (err instanceof BisnisError) {
        return res.status(err.status).json({ message: err.message });
    }
    if (err?.code === 'ER_LOCK_DEADLOCK' || err?.code === 'ER_LOCK_WAIT_TIMEOUT') {
        return res.status(409).json({ message: 'Faktur sedang diproses pengguna lain, silakan coba lagi.' });
    }
    console.error(`[${label}] Error:`, err);
    return res.status(500).json({ message: 'Terjadi kesalahan pada server, silakan coba lagi.' });
}

// ---------------------------------------------------------------------------
// HELPER DOMAIN
// ---------------------------------------------------------------------------

// Ambil satuan resmi (nama kanonik + rasio ke pcs). null = tidak valid/tidak terdaftar.
async function ambilSatuan(conn, kode, namaSatuan) {
    const [rows] = await conn.query(
        `SELECT nama_satuan, rasio_ke_pcs FROM barang_satuan
          WHERE kode_barang = ? AND UPPER(nama_satuan) = UPPER(?)
          LIMIT 1`,
        [kode, namaSatuan]
    );
    if (rows.length > 0) {
        const rasio = Number(rows[0].rasio_ke_pcs);
        return Number.isSafeInteger(rasio) && rasio >= 1
            ? { nama: String(rows[0].nama_satuan), rasio }
            : null;
    }
    if (String(namaSatuan).trim().toUpperCase() === 'PCS') return { nama: 'PCS', rasio: 1 };
    return null;
}

// Ubah stok dengan guard anti-minus. delta + = masuk, - = keluar.
async function ubahStok(conn, kode, deltaPcs) {
    if (deltaPcs === 0) return;
    const [r] = await conn.query(
        `UPDATE barang SET stok_pcs = stok_pcs + ?
          WHERE kode_barang = ? AND stok_pcs + ? >= 0`,
        [deltaPcs, kode, deltaPcs]
    );
    if (r.affectedRows !== 1) {
        throw tolak(409, 'Stok berubah saat transaksi diproses, silakan coba lagi.');
    }
}

// Satu baris stok_log (urutan harus sama dengan SQL_INSERT_STOK_LOG).
const barisStokLog = ({
    waktu, kode, stokAwal, perubahanPcs, satuan, qtyInput,
    noFaktur, idDetail, keterangan, idAdmin, hppPerPcs = null
}) => [
        waktu,                                   // tanggal
        kode,                                    // kode_barang
        stokAwal,                                // stok_awal
        0,                                       // pembelian
        0,                                       // penjualan
        stokAwal + perubahanPcs,                 // stok_akhir
        'PENYESUAIAN',                           // jenis_transaksi
        'BAGUS',                                 // kondisi
        Math.abs(perubahanPcs),                  // jumlah (PCS, selalu positif)
        perubahanPcs,                            // qty_perubahan (+ masuk, - keluar)
        String(satuan || 'PCS').toUpperCase().slice(0, 30), // satuan_input
        qtyInput,                                // qty_input
        'PENJUALAN',                             // referensi_tipe
        noFaktur,                                // referensi_no
        idDetail,                                // referensi_id
        hppPerPcs,                               // hpp_per_pcs
        String(keterangan).slice(0, 255),        // keterangan
        idAdmin ? String(idAdmin).slice(0, 50) : null // dibuat_oleh
    ];

const SQL_INSERT_STOK_LOG = `INSERT INTO stok_log (
    tanggal, kode_barang, stok_awal, pembelian, penjualan, stok_akhir,
    jenis_transaksi, kondisi, jumlah, qty_perubahan,
    satuan_input, qty_input, referensi_tipe, referensi_no, referensi_id,
    hpp_per_pcs, keterangan, dibuat_oleh
) VALUES ?`;

// Hitung total header & sisa piutang baru dari SELISIH nilai item.
// Cara selisih menjaga diskon global, cicilan (pembayaran_piutang) & potongan retur.
function hitungKeuanganBaru(header, delta) {
    const sisaLama = Number(header.sisa_piutang) || 0;
    const grandLama = Number(header.grand_total) || 0;
    const ppnPersen = Number(header.ppn_persen) || 0;

    const dppBaru = (Number(header.total_harga) || 0) + delta;
    if (dppBaru < 0) {
        throw tolak(409,
            `Perubahan ditolak: total item akan lebih kecil dari diskon faktur ` +
            `(total jadi ${rupiah(dppBaru)}). Kurangi diskon faktur atau ubah item lain terlebih dahulu.`);
    }

    const ppnBaru = Math.round((dppBaru * ppnPersen) / 100);
    const grandBaru = dppBaru + ppnBaru;

    let sisaBaru = sisaLama + (grandBaru - grandLama);
    if (sisaBaru < 0) {
        if (!IZINKAN_KELEBIHAN_BAYAR) {
            throw tolak(409,
                `Perubahan ditolak: nilai faktur akan lebih kecil dari uang yang sudah dibayar ` +
                `(kelebihan ${rupiah(-sisaBaru)}). Selesaikan lewat retur/refund terlebih dahulu.`);
        }
        sisaBaru = 0;
    }
    return {
        totalBaru: dppBaru, ppnBaru, grandBaru, sisaBaru,
        deltaEfektif: sisaBaru - sisaLama
    };
}





async function simpanKeuanganFaktur(conn, noFaktur, keu) {
    await conn.query(
        `UPDATE penjualan_header
    SET total_harga = ?, dpp_total = ?, ppn_nominal = ?, grand_total = ?,
        sisa_piutang = ?, status = ?
  WHERE no_faktur = ?`,
        [keu.totalBaru, keu.totalBaru, keu.ppnBaru, keu.grandBaru,
        keu.sisaBaru, keu.sisaBaru <= 0 ? STATUS_LUNAS : STATUS_PIUTANG, noFaktur]
    );

    // Uang yang diterima tidak berubah; hanya potret saldo riwayat yang digeser.
    if (keu.deltaEfektif !== 0) {
        await conn.query(
            `UPDATE pembayaran_piutang_detail
                SET sisa_sebelum = GREATEST(0, CAST(sisa_sebelum AS SIGNED) + ?),
                    sisa_sesudah = GREATEST(0, CAST(sisa_sesudah AS SIGNED) + ?)
              WHERE no_faktur = ?`,
            [keu.deltaEfektif, keu.deltaEfektif, noFaktur]
        );
    }
}

async function itemSudahDiretur(conn, idDetail) {
    const [rows] = await conn.query(
        `SELECT 1 FROM retur_detail WHERE id_detail_penjualan = ? LIMIT 1`,
        [idDetail]
    );
    return rows.length > 0;
}




// ===========================================================================
// HAPUS ITEM FAKTUR
// Payload: { no_faktur, faktur: { id_detail } }
// ===========================================================================
export async function HAPUSITEMFAKTUR(req, res) {
    // Opsional: terisi kalau route memakai middleware auth yang sama dengan ProsesPesanan.
    // Kalau kosong, kolom dibuat_oleh di stok_log diisi NULL (request tidak diblokir).
    const idAdmin = req.id_admin ?? null;

    const body = adalahObjek(req.body) ? req.body : {};
    const noFaktur = bersih(body.no_faktur, 50);
    const idDetail = keInt(adalahObjek(body.faktur) ? body.faktur.id_detail : null);

    if (!noFaktur || !idDetail || idDetail < 1) {
        return res.status(400).json({ message: 'Data faktur dan id_detail wajib diisi!' });
    }

    try {
        const hasil = await denganTransaksi(async (conn) => {
            const waktu = waktuSekarang();

            // 1) Kunci header faktur
            const [headerRows] = await conn.query(
                `SELECT total_harga, sisa_piutang, grand_total, ppn_persen
                   FROM penjualan_header
                  WHERE no_faktur = ?
                  FOR UPDATE`,
                [noFaktur]
            );
            if (headerRows.length === 0) throw tolak(404, 'Faktur tidak ditemukan!');
            const header = headerRows[0];

            // 2) Item yang dihapus (selalu dari DB)
            const [itemRows] = await conn.query(
                `SELECT kode_barang, satuan, jumlah_keluar, qty_bonus, total_harga, hpp_per_unit
                   FROM penjualan_detail
                  WHERE id_detail = ? AND no_faktur = ?
                  FOR UPDATE`,
                [idDetail, noFaktur]
            );
            if (itemRows.length === 0) throw tolak(404, 'Item faktur tidak ditemukan!');
            const item = itemRows[0];

            // 3) Item yang sudah diretur: stoknya sudah dikembalikan lewat retur
            if (await itemSudahDiretur(conn, idDetail)) {
                throw tolak(409, 'Item ini sudah pernah diretur, tidak bisa dihapus!');
            }

            // 4) Jangan sisakan faktur kosong
            if (!IZINKAN_HAPUS_ITEM_TERAKHIR) {
                const [cnt] = await conn.query(
                    `SELECT COUNT(*) AS n FROM penjualan_detail WHERE no_faktur = ?`,
                    [noFaktur]
                );
                if (Number(cnt[0].n) <= 1) {
                    throw tolak(409, 'Ini item terakhir pada faktur. Batalkan/retur faktur, bukan hapus item.');
                }
            }

            // 5) Keuangan: kurangi sebesar nilai item (cek kelebihan bayar dulu)
            const totalItem = Number(item.total_harga) || 0;
            const keu = hitungKeuanganBaru(header, -totalItem);

            // 6) Stok: hitung pcs yang dikembalikan (rasio WAJIB valid, tidak ditebak)
            const satuan = await ambilSatuan(conn, item.kode_barang, item.satuan);
            if (!satuan) {
                throw tolak(409,
                    `Satuan "${item.satuan}" pada item ini tidak lagi terdaftar, stok tidak bisa dikembalikan otomatis. Hubungi admin.`);
            }

            const jumlahLama = (Number(item.jumlah_keluar) || 0) + (Number(item.qty_bonus) || 0);
            const pcsKembali = jumlahLama * satuan.rasio;
            if (!Number.isSafeInteger(pcsKembali) || pcsKembali <= 0) {
                throw tolak(409, 'Data jumlah item tidak valid, hubungi admin.');
            }

            const [stokRows] = await conn.query(
                `SELECT stok_pcs FROM barang WHERE kode_barang = ? FOR UPDATE`,
                [item.kode_barang]
            );
            if (stokRows.length > 0) {
                const stokAwal = Number(stokRows[0].stok_pcs) || 0;
                await ubahStok(conn, item.kode_barang, pcsKembali);

                const hppUnit = item.hpp_per_unit == null ? NaN : Number(item.hpp_per_unit);
                await conn.query(SQL_INSERT_STOK_LOG, [[
                    barisStokLog({
                        waktu,
                        kode: item.kode_barang,
                        stokAwal,
                        perubahanPcs: pcsKembali,
                        satuan: satuan.nama,
                        qtyInput: jumlahLama,
                        noFaktur,
                        idDetail,
                        keterangan: `Item dihapus dari faktur ${noFaktur}, stok dikembalikan`,
                        idAdmin,
                        hppPerPcs: Number.isFinite(hppUnit) ? bulat4(hppUnit / satuan.rasio) : null
                    })
                ]]);
            } else {
                console.warn(`[HAPUSITEMFAKTUR] barang ${item.kode_barang} tidak ada di master, stok tidak dikembalikan`);
            }

            // 7) Hapus item, simpan keuangan
            await conn.query(
                `DELETE FROM penjualan_detail WHERE id_detail = ? AND no_faktur = ?`,
                [idDetail, noFaktur]
            );
            await simpanKeuanganFaktur(conn, noFaktur, keu);

            return { total_belanja_baru: keu.totalBaru, sisa_piutang_baru: keu.sisaBaru };
        });

        return res.status(200).json({
            message: 'Berhasil menghapus item dan memperbarui faktur',
            ...hasil
        });
    } catch (err) {
        return kirimError(res, err, 'HAPUSITEMFAKTUR');
    }
}





// ===========================================================================
// EDIT ITEM FAKTUR (termasuk ganti barang)
// Payload: { no_faktur, faktur: { id_detail, kode_barang, satuan,
//                                 jumlah_keluar, harga_jual, diskon } }
// ===========================================================================
export async function EDITITEMFAKTUR(req, res) {
    // Opsional: terisi kalau route memakai middleware auth yang sama dengan ProsesPesanan.
    // Kalau kosong, kolom dibuat_oleh di stok_log diisi NULL (request tidak diblokir).
    const idAdmin = req.id_admin ?? null;

    const body = adalahObjek(req.body) ? req.body : {};
    const faktur = adalahObjek(body.faktur) ? body.faktur : null;

    // ---------------- VALIDASI INPUT ----------------
    const noFaktur = bersih(body.no_faktur, 50);
    if (!faktur || !noFaktur) {
        return res.status(400).json({ message: 'Data faktur dan detail item wajib diisi!' });
    }

    const idDetail = keInt(faktur.id_detail);
    const kodeBarang = bersih(faktur.kode_barang, 50);
    const satuanInput = bersih(faktur.satuan, 30);
    if (!idDetail || idDetail < 1 || !kodeBarang) {
        return res.status(400).json({ message: 'Data faktur dan detail item wajib diisi!' });
    }
    if (!satuanInput) {
        return res.status(400).json({ message: 'Satuan wajib diisi!' });
    }

    const jumlahKeluar = keInt(faktur.jumlah_keluar);
    if (!jumlahKeluar || jumlahKeluar < 1 || jumlahKeluar > MAKS_JUMLAH) {
        return res.status(400).json({
            message: `Jumlah harus bilangan bulat 1 - ${MAKS_JUMLAH.toLocaleString('id-ID')}!`
        });
    }

    // harga kosong/0 -> pakai harga resmi
    const hargaKosong = faktur.harga_jual === undefined || faktur.harga_jual === null || faktur.harga_jual === '';
    const hargaJualInput = hargaKosong ? 0 : keInt(faktur.harga_jual);
    if (hargaJualInput === null || hargaJualInput > MAKS_RUPIAH) {
        return res.status(400).json({ message: 'Harga jual harus bilangan bulat >= 0 dan wajar!' });
    }

    const diskonKosong = faktur.diskon === undefined || faktur.diskon === null || faktur.diskon === '';
    const diskonInput = diskonKosong ? 0 : keInt(faktur.diskon);
    if (diskonInput === null || diskonInput > MAKS_RUPIAH) {
        return res.status(400).json({ message: 'Diskon harus bilangan bulat >= 0 (rupiah)!' });
    }

    try {
        const hasil = await denganTransaksi(async (conn) => {
            const waktu = waktuSekarang();

            // 1) Kunci header faktur (serialisasi dengan bayar piutang / retur / edit lain)
            const [headerRows] = await conn.query(
                `SELECT total_harga, sisa_piutang, grand_total, ppn_persen
                   FROM penjualan_header
                  WHERE no_faktur = ?
                  FOR UPDATE`,
                [noFaktur]
            );
            if (headerRows.length === 0) throw tolak(404, 'Faktur tidak ditemukan!');
            const header = headerRows[0];

            // 2) Item lama
            const [oldRows] = await conn.query(
                `SELECT kode_barang, satuan, jumlah_keluar, harga_jual, diskon, total_harga, hpp_per_unit
                   FROM penjualan_detail
                  WHERE id_detail = ? AND no_faktur = ?
                  FOR UPDATE`,
                [idDetail, noFaktur]
            );

            if (oldRows.length === 0) throw tolak(404, 'Item detail faktur tidak ditemukan!');
            const oldItem = oldRows[0];

            // GUARD: baris bonus murni (jumlah_keluar = 0) tidak boleh diedit
            if (Number(oldItem.jumlah_keluar) <= 0) {
                throw tolak(409, 'Barang bonus tidak bisa diedit. Hapus item bonus ini lalu tambah ulang.');
            }

            // 3) Item yang sudah pernah diretur tidak boleh diubah
            if (await itemSudahDiretur(conn, idDetail)) {
                throw tolak(409, 'Item ini sudah pernah diretur, tidak bisa diedit!');
            }

            // 4) Satuan lama & baru (rasio wajib valid, tidak ditebak)
            const satuanLama = await ambilSatuan(conn, oldItem.kode_barang, oldItem.satuan);
            if (!satuanLama) {
                throw tolak(409,
                    `Satuan lama "${oldItem.satuan}" pada item ini tidak lagi terdaftar, stok tidak bisa dihitung otomatis. Hubungi admin.`);
            }
            const satuanBaru = await ambilSatuan(conn, kodeBarang, satuanInput);
            if (!satuanBaru) {
                throw tolak(400, `Satuan "${satuanInput}" tidak terdaftar untuk barang ini!`);
            }

            const pcsLama = (Number(oldItem.jumlah_keluar) || 0) * satuanLama.rasio;
            const pcsBaru = jumlahKeluar * satuanBaru.rasio;
            if (!Number.isSafeInteger(pcsLama) || !Number.isSafeInteger(pcsBaru) || pcsBaru < 1) {
                throw tolak(400, 'Jumlah terlalu besar atau tidak valid!');
            }

            // 5) Harga resmi bila kosong/0
            let hargaJualFinal = hargaJualInput;
            if (hargaJualFinal === 0) {
                const [hs] = await conn.query(
                    `SELECT harga_jual FROM barang_satuan
                      WHERE kode_barang = ? AND UPPER(nama_satuan) = UPPER(?)
                      LIMIT 1`,
                    [kodeBarang, satuanBaru.nama]
                );
                if (hs.length > 0) {
                    hargaJualFinal = Math.max(0, Math.round(Number(hs[0].harga_jual) || 0));
                }
                if (hargaJualFinal === 0) {
                    const [hb] = await conn.query(
                        `SELECT harga_jual_produk_ke_pelanggan FROM barang WHERE kode_barang = ?`,
                        [kodeBarang]
                    );
                    if (hb.length > 0) {
                        hargaJualFinal = Math.max(0, Math.round(Number(hb[0].harga_jual_produk_ke_pelanggan) || 0));
                    }
                }
            }
            if (hargaJualFinal <= 0) {
                throw tolak(400, 'Harga jual tidak valid: harga resmi barang/satuan ini belum diatur.');
            }

            const subtotalKotor = jumlahKeluar * hargaJualFinal;
            if (subtotalKotor > MAKS_RUPIAH) {
                throw tolak(400, `Subtotal item terlalu besar (maks ${rupiah(MAKS_RUPIAH)})!`);
            }
            if (diskonInput > subtotalKotor) {
                throw tolak(400,
                    `Diskon (${rupiah(diskonInput)}) tidak boleh melebihi subtotal item (${rupiah(subtotalKotor)})!`);
            }
            const totalItemBaru = subtotalKotor - diskonInput;

            const sama = oldItem.kode_barang === kodeBarang;

            // 6) Tidak ada perubahan sama sekali -> tidak perlu menulis apa pun
            const tanpaPerubahan =
                sama &&
                satuanLama.nama.toUpperCase() === satuanBaru.nama.toUpperCase() &&
                Number(oldItem.jumlah_keluar) === jumlahKeluar &&
                Number(oldItem.harga_jual) === hargaJualFinal &&
                Number(oldItem.diskon) === diskonInput;
            if (tanpaPerubahan) {
                return {
                    tanpaPerubahan: true,
                    kode_barang: kodeBarang,
                    satuan: satuanBaru.nama,
                    jumlah_keluar: jumlahKeluar,
                    harga_jual: hargaJualFinal,
                    diskon: diskonInput,
                    total_harga_item: totalItemBaru,
                    total_belanja_baru: Number(header.total_harga) || 0,
                    sisa_piutang_baru: Number(header.sisa_piutang) || 0
                };
            }

            // 7) Keuangan (cek kelebihan bayar SEBELUM menyentuh stok)
            const delta = totalItemBaru - (Number(oldItem.total_harga) || 0);
            const keu = hitungKeuanganBaru(header, delta);

            // 8) Stok: kunci barang dengan urutan tetap (anti deadlock), snapshot stok awal
            const daftarKode = [...new Set([oldItem.kode_barang, kodeBarang])].sort();
            const [stokRows] = await conn.query(
                `SELECT kode_barang, stok_pcs FROM barang
                  WHERE kode_barang IN (?)
                  ORDER BY kode_barang
                  FOR UPDATE`,
                [daftarKode]
            );
            const stokAwal = new Map(stokRows.map((r) => [r.kode_barang, Number(r.stok_pcs) || 0]));

            if (!stokAwal.has(kodeBarang)) throw tolak(404, 'Barang tidak ditemukan!');

            const lamaAdaDiMaster = stokAwal.has(oldItem.kode_barang);
            const stokTersedia = sama
                ? stokAwal.get(kodeBarang) + pcsLama     // stok lama dikembalikan dulu
                : stokAwal.get(kodeBarang);
            if (stokTersedia < pcsBaru) {
                throw tolak(409,
                    `Stok tidak mencukupi! Stok tersedia: ${stokTersedia} pcs, dibutuhkan: ${pcsBaru} pcs.`);
            }

            const idItem = idDetail;
            const logRows = [];

            if (sama) {
                const net = pcsLama - pcsBaru; // + stok kembali, - stok keluar
                if (net !== 0) {
                    await ubahStok(conn, kodeBarang, net);
                    logRows.push(barisStokLog({
                        waktu, kode: kodeBarang, stokAwal: stokAwal.get(kodeBarang),
                        perubahanPcs: net, satuan: 'PCS', qtyInput: Math.abs(net),
                        noFaktur, idDetail: idItem, idAdmin,
                        keterangan: `Edit item faktur ${noFaktur}: ${pcsLama} pcs -> ${pcsBaru} pcs`
                    }));
                }
            } else {
                if (lamaAdaDiMaster) {
                    await ubahStok(conn, oldItem.kode_barang, pcsLama);
                    logRows.push(barisStokLog({
                        waktu, kode: oldItem.kode_barang, stokAwal: stokAwal.get(oldItem.kode_barang),
                        perubahanPcs: pcsLama, satuan: satuanLama.nama,
                        qtyInput: Number(oldItem.jumlah_keluar) || 0,
                        noFaktur, idDetail: idItem, idAdmin,
                        keterangan: `Item diganti di faktur ${noFaktur}, barang lama dikembalikan`
                    }));
                } else {
                    console.warn(`[EDITITEMFAKTUR] barang lama ${oldItem.kode_barang} tidak ada di master, stok tidak dikembalikan`);
                }
                await ubahStok(conn, kodeBarang, -pcsBaru);
                logRows.push(barisStokLog({
                    waktu, kode: kodeBarang, stokAwal: stokAwal.get(kodeBarang),
                    perubahanPcs: -pcsBaru, satuan: satuanBaru.nama, qtyInput: jumlahKeluar,
                    noFaktur, idDetail: idItem, idAdmin,
                    keterangan: `Item diganti di faktur ${noFaktur}, barang baru dipotong`
                }));
            }

            if (logRows.length > 0) {
                await conn.query(SQL_INSERT_STOK_LOG, [logRows]);
            }

            // 9) HPP per unit: ikut disesuaikan bila barang/satuan berubah
            let hppBaru = null; // null = tidak diubah
            let peringatan = null;
            const satuanBerubah = satuanLama.nama.toUpperCase() !== satuanBaru.nama.toUpperCase();
            if (!sama || satuanBerubah) {
                if (sama) {
                    // barang sama, satuan beda: pertahankan HPP historis, konversi per satuan
                    if (oldItem.hpp_per_unit != null && Number.isFinite(Number(oldItem.hpp_per_unit))) {
                        hppBaru = bulat2((Number(oldItem.hpp_per_unit) / satuanLama.rasio) * satuanBaru.rasio);
                    }
                } else {
                    // barang beda: pakai HPP per pcs dari pembelian terakhir barang baru
                    const [hr] = await conn.query(
                        `SELECT hpp_per_pcs FROM stok_log
                          WHERE kode_barang = ? AND jenis_transaksi = 'PEMBELIAN' AND hpp_per_pcs IS NOT NULL
                          ORDER BY id_stok DESC LIMIT 1`,
                        [kodeBarang]
                    );
                    if (hr.length > 0 && Number.isFinite(Number(hr[0].hpp_per_pcs))) {
                        hppBaru = bulat2(Number(hr[0].hpp_per_pcs) * satuanBaru.rasio);
                    }
                }
                // ===== TAMBAHAN: cadangan HPP dari master barang (barang tanpa riwayat pembelian) =====
                if (hppBaru === null && !sama) {
                    const [hd] = await conn.query(
                        `SELECT harga_dasar,
                                IFNULL(persentase_diskon_distributor, 0) AS diskon_dist,
                                (SELECT MAX(rasio_ke_pcs) FROM barang_satuan WHERE kode_barang = barang.kode_barang) AS rasio_acuan
                           FROM barang WHERE kode_barang = ?`,
                        [kodeBarang]
                    );
                    if (hd.length > 0) {
                        const hargaDasar = Number(hd[0].harga_dasar) || 0;
                        const diskonDist = Math.min(100, Math.max(0, Number(hd[0].diskon_dist) || 0));
                        const rasioAcuan = Number(hd[0].rasio_acuan) || 1;
                        if (hargaDasar > 0) {
                            hppBaru = bulat2(((hargaDasar * (1 - diskonDist / 100)) / rasioAcuan) * satuanBaru.rasio);
                        }
                    }
                }
                // ===== AKHIR TAMBAHAN =====
                if (hppBaru === null) {
                    peringatan = 'HPP item tidak dapat dihitung ulang otomatis, nilai HPP lama dipertahankan. Periksa manual.';
                    console.warn(`[EDITITEMFAKTUR] HPP tidak dihitung ulang: faktur ${noFaktur}, id_detail ${idDetail}`);
                }
            }

            // 10) Update detail & keuangan header
            await conn.query(
                `UPDATE penjualan_detail
                    SET kode_barang = ?, satuan = ?, jumlah_keluar = ?,
                        harga_jual = ?, diskon = ?, total_harga = ?,
                        hpp_per_unit = COALESCE(?, hpp_per_unit)
                  WHERE id_detail = ? AND no_faktur = ?`,
                [kodeBarang, satuanBaru.nama, jumlahKeluar, hargaJualFinal, diskonInput,
                    totalItemBaru, hppBaru, idDetail, noFaktur]
            );
            await simpanKeuanganFaktur(conn, noFaktur, keu);

            return {
                tanpaPerubahan: false,
                peringatan,
                kode_barang: kodeBarang,
                satuan: satuanBaru.nama,
                jumlah_keluar: jumlahKeluar,
                harga_jual: hargaJualFinal,
                diskon: diskonInput,
                total_harga_item: totalItemBaru,
                total_belanja_baru: keu.totalBaru,
                sisa_piutang_baru: keu.sisaBaru
            };
        });

        const { tanpaPerubahan, peringatan, ...data } = hasil;
        return res.status(200).json({
            message: tanpaPerubahan
                ? 'Tidak ada perubahan pada item'
                : 'Berhasil mengedit item dan memperbarui faktur',
            ...(peringatan ? { peringatan } : {}),
            data
        });
    } catch (err) {
        return kirimError(res, err, 'EDITITEMFAKTUR');
    }
}







export const ubahKeteranganFaktur = async (req, res) => {
    try {

        if (!req.id_admin) {
            return res.status(403).json({ message: 'id admin tidak ada!' });
        }

        // 2. Validasi input
        const { no_faktur, keterangan } = req.body;

        if (!no_faktur || typeof no_faktur !== 'string') {
            return res.status(400).json({ message: 'no_faktur wajib diisi' });
        }
        if (keterangan !== undefined && typeof keterangan !== 'string') {
            return res.status(400).json({ message: 'keterangan harus berupa teks' });
        }

        const keteranganBersih = (keterangan || '').trim();

        if (keteranganBersih.length > 100) { // sesuaikan dengan panjang kolom di DB
            return res.status(400).json({ message: 'Keterangan maksimal 255 karakter' });
        }

        // 3. Update (query berparameter, aman dari SQL injection)
        const [result] = await db.query(
            'UPDATE penjualan_header SET keterangan = ? WHERE no_faktur = ?',
            [keteranganBersih, no_faktur]
        );

        if (result.affectedRows === 0) {
            return res.status(404).json({ message: 'Faktur tidak ditemukan' });
        }

        return res.json({ message: 'Keterangan berhasil diubah', keterangan: keteranganBersih });
    } catch (error) {
        console.error('ubahKeteranganFaktur error:', error);
        return res.status(500).json({ message: 'Terjadi kesalahan server' });
    }
};



// TAMBAH ITEM FAKTUR //
// ===========================================================================
// TAMBAH ITEM KE FAKTUR YANG SUDAH ADA
// Payload: { no_faktur, items: [{ kode_barang, satuan, jumlah_keluar, diskon }] }
// Harga SELALU diambil dari DB (sama seperti ProsesPesanan), bukan dari FE.
// ===========================================================================
const MAKS_ITEM_TAMBAH = 50;

export async function TAMBAHITEMFAKTUR(req, res) {
    const idAdmin = req.id_admin ?? null;
    const body = adalahObjek(req.body) ? req.body : {};
    const noFaktur = bersih(body.no_faktur, 50);
    const daftar = Array.isArray(body.items) ? body.items : null;

    if (!noFaktur || !daftar || daftar.length < 1 || daftar.length > MAKS_ITEM_TAMBAH) {
        return res.status(400).json({ message: `Nomor faktur dan 1-${MAKS_ITEM_TAMBAH} item wajib diisi!` });
    }

    // ---------- Validasi input ----------
    const items = [];
    const sudahAda = new Set();
    for (const raw of daftar) {
        if (!adalahObjek(raw)) return res.status(400).json({ message: 'Format item tidak valid!' });

        const kode = bersih(raw.kode_barang, 50);
        const satuanInput = bersih(raw.satuan, 30);
        const jumlah = keInt(raw.jumlah_keluar);
        const diskonKosong = raw.diskon === undefined || raw.diskon === null || raw.diskon === '';
        const diskon = diskonKosong ? 0 : keInt(raw.diskon);

        if (!kode || !satuanInput) {
            return res.status(400).json({ message: 'Kode barang dan satuan wajib diisi!' });
        }
        if (!jumlah || jumlah < 1 || jumlah > MAKS_JUMLAH) {
            return res.status(400).json({ message: `Jumlah '${kode}' harus bilangan bulat 1 - ${MAKS_JUMLAH.toLocaleString('id-ID')}!` });
        }
        if (diskon === null || diskon > MAKS_RUPIAH) {
            return res.status(400).json({ message: `Diskon '${kode}' harus bilangan bulat >= 0 (rupiah)!` });
        }
        if (sudahAda.has(kode)) {
            return res.status(400).json({ message: `Barang '${kode}' terkirim dobel, gabungkan jumlahnya.` });
        }

        sudahAda.add(kode);
        items.push({ kode, satuanInput, jumlah, diskon });
    }

    try {
        const hasil = await denganTransaksi(async (conn) => {
            const waktu = waktuSekarang();

            // 1) Kunci header faktur
            const [headerRows] = await conn.query(
                `SELECT total_harga, sisa_piutang, grand_total, ppn_persen
                   FROM penjualan_header
                  WHERE no_faktur = ?
                  FOR UPDATE`,
                [noFaktur]
            );
            if (headerRows.length === 0) throw tolak(404, 'Faktur tidak ditemukan!');
            const header = headerRows[0];

            // 1b) GUARD: tolak jika kode barang sudah ada di faktur ini
            const kodeDicek = items.map((i) => i.kode);
            const [adaRows] = await conn.query(
                `SELECT DISTINCT d.kode_barang, b.nama_barang
                   FROM penjualan_detail d
                   LEFT JOIN barang b ON b.kode_barang = d.kode_barang
                  WHERE d.no_faktur = ?
                    AND d.kode_barang IN (?)`,
                [noFaktur, kodeDicek]
            );
            if (adaRows.length > 0) {
                const daftarAda = adaRows
                    .map((r) => `${String(r.kode_barang).trim()}${r.nama_barang ? ` (${r.nama_barang})` : ''}`)
                    .join(', ');
                throw tolak(409, `Barang sudah ada di faktur ${noFaktur}: ${daftarAda}. Gunakan Edit Item untuk mengubah jumlahnya.`);
            }

            // 2) Data resmi satuan (harga + rasio) dan barang
            const kodeList = items.map((i) => i.kode).sort();

            const [satuanRows] = await conn.query(
                `SELECT kode_barang, nama_satuan, rasio_ke_pcs, harga_jual
                   FROM barang_satuan WHERE kode_barang IN (?)`,
                [kodeList]
            );
            const satuanMap = new Map(satuanRows.map((r) => [
                `${String(r.kode_barang).trim()}|${String(r.nama_satuan).trim().toUpperCase()}`, r
            ]));
            const rasioAcuan = new Map();
            for (const r of satuanRows) {
                const k = String(r.kode_barang).trim();
                const rs = Number(r.rasio_ke_pcs);
                if (!rasioAcuan.has(k) || rs > rasioAcuan.get(k)) rasioAcuan.set(k, rs);
            }

            const [barangRows] = await conn.query(
                `SELECT kode_barang, nama_barang, stok_pcs, harga_dasar, persentase_diskon_distributor
                   FROM barang
                  WHERE kode_barang IN (?)
                  ORDER BY kode_barang
                  FOR UPDATE`,
                [kodeList]
            );
            const barangMap = new Map(barangRows.map((b) => [String(b.kode_barang).trim(), b]));

            // 3) Hitung & validasi tiap item
            const siap = [];
            let delta = 0;
            for (const it of items) {
                const barang = barangMap.get(it.kode);
                if (!barang) throw tolak(404, `Barang '${it.kode}' tidak ditemukan!`);

                const sat = satuanMap.get(`${it.kode}|${it.satuanInput.toUpperCase()}`);
                if (!sat) throw tolak(400, `Satuan '${it.satuanInput}' tidak tersedia untuk '${barang.nama_barang}'!`);

                const rasio = Number(sat.rasio_ke_pcs);
                const harga = Math.round(Number(sat.harga_jual) || 0);
                if (!Number.isSafeInteger(rasio) || rasio < 1 || harga <= 0) {
                    throw tolak(409, `Harga/rasio '${barang.nama_barang}' belum diatur dengan benar.`);
                }

                const subtotal = it.jumlah * harga;
                if (subtotal > MAKS_RUPIAH) throw tolak(400, `Subtotal '${barang.nama_barang}' terlalu besar!`);
                if (it.diskon > subtotal) {
                    throw tolak(400, `Diskon '${barang.nama_barang}' (${rupiah(it.diskon)}) melebihi subtotal (${rupiah(subtotal)})!`);
                }

                const pcs = it.jumlah * rasio;
                const stok = Number(barang.stok_pcs) || 0;
                if (!Number.isSafeInteger(pcs) || stok < pcs) {
                    throw tolak(409, `Stok '${barang.nama_barang}' tidak mencukupi (Tersedia: ${stok} pcs, Diminta: ${pcs} pcs)`);
                }

                const diskonDist = Math.min(100, Math.max(0, Number(barang.persentase_diskon_distributor) || 0));
                const hppPerUnit = bulat2(
                    (((Number(barang.harga_dasar) || 0) * (1 - diskonDist / 100)) / (rasioAcuan.get(it.kode) || 1)) * rasio
                );

                const total = subtotal - it.diskon;
                delta += total;

                siap.push({
                    kode: it.kode, satuanNama: String(sat.nama_satuan), rasio, harga,
                    jumlah: it.jumlah, diskon: it.diskon, total, pcs, hppPerUnit, stokAwal: stok
                });
            }

            // 4) Keuangan faktur (total, PPN, grand total, piutang, status)
            const keu = hitungKeuanganBaru(header, delta);

            // 5) Insert detail satu-satu (butuh id_detail untuk stok_log), potong stok
            const logRows = [];
            for (const s of siap) {
                const [ins] = await conn.query(
                    `INSERT INTO penjualan_detail
                       (no_faktur, kode_barang, satuan, jumlah_keluar, qty_bonus, harga_jual, diskon, total_harga, hpp_per_unit)
                     VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)`,
                    [noFaktur, s.kode, s.satuanNama, s.jumlah, s.harga, s.diskon, s.total, s.hppPerUnit]
                );

                await ubahStok(conn, s.kode, -s.pcs);

                logRows.push(barisStokLog({
                    waktu, kode: s.kode, stokAwal: s.stokAwal,
                    perubahanPcs: -s.pcs, satuan: s.satuanNama, qtyInput: s.jumlah,
                    noFaktur, idDetail: ins.insertId, idAdmin,
                    keterangan: `Item ditambahkan ke faktur ${noFaktur}`,
                    hppPerPcs: bulat4(s.hppPerUnit / s.rasio)
                }));
            }
            await conn.query(SQL_INSERT_STOK_LOG, [logRows]);

            await simpanKeuanganFaktur(conn, noFaktur, keu);

            return {
                jumlah_item_ditambah: siap.length,
                total_belanja_baru: keu.totalBaru,
                grand_total_baru: keu.grandBaru,
                sisa_piutang_baru: keu.sisaBaru
            };
        });

        return res.status(200).json({ message: 'Berhasil menambahkan item ke faktur', ...hasil });
    } catch (err) {
        return kirimError(res, err, 'TAMBAHITEMFAKTUR');
    }
}



// ===========================================================================
// HAPUS SELURUH FAKTUR (pesanan dibatalkan)
// Payload: { no_faktur }
// ===========================================================================

export async function HAPUSFAKTUR(req, res) {
    const idAdmin = req.id_admin ?? null;

    if (!idAdmin) return res.status(403).json({ message: 'id admin tidak ada!' });

    const body = adalahObjek(req.body) ? req.body : {};
    const noFaktur = bersih(body.no_faktur, 50);
    if (!noFaktur) return res.status(400).json({ message: 'no_faktur wajib diisi!' });

    try {
        const hasil = await denganTransaksi(async (conn) => {
            const waktu = waktuSekarang();

            // // 1) Kunci header
            // const [hRows] = await conn.query(
            //     `SELECT pembayaran FROM penjualan_header WHERE no_faktur = ? FOR UPDATE`,
            //     [noFaktur]
            // );
            // if (hRows.length === 0) throw tolak(404, 'Faktur tidak ditemukan!');
            // if ((Number(hRows[0].pembayaran) || 0) > 0) {
            //     throw tolak(409, 'Faktur sudah ada pembayaran, tidak bisa dihapus. Selesaikan lewat retur/refund.');
            // }

            // const [bayarRows] = await conn.query(
            //     `SELECT 1 FROM pembayaran_piutang_detail WHERE no_faktur = ? LIMIT 1`,
            //     [noFaktur]
            // );
            // if (bayarRows.length > 0) {
            //     throw tolak(409, 'Faktur punya riwayat pembayaran piutang, tidak bisa dihapus.');
            // }



            // DITAMBAH: wadah alasan penolakan
            const alasan = [];

            // 1) Kunci header
            const [hRows] = await conn.query(
                `SELECT pembayaran, status FROM penjualan_header WHERE no_faktur = ? FOR UPDATE`,
                [noFaktur]
            );
            if (hRows.length === 0) throw tolak(404, 'Faktur tidak ditemukan!');

            const sudahBayar = Number(hRows[0].pembayaran) || 0;
            if (sudahBayar > 0) {
                alasan.push(`Faktur ini sudah ada pembayaran sebesar Rp ${sudahBayar.toLocaleString('id-ID')}.`);
            }

            const [bayarRows] = await conn.query(
                `SELECT 1 FROM pembayaran_piutang_detail WHERE no_faktur = ? LIMIT 1`,
                [noFaktur]
            );
            if (bayarRows.length > 0) {
                alasan.push('Faktur ini punya riwayat pembayaran piutang.');
            }

            if (/^lunas$/i.test(String(hRows[0].status || '').trim())) {
                alasan.push('Faktur ini sudah pernah berstatus lunas.');
            }


            // 2) Semua item faktur
            const [items] = await conn.query(
                `SELECT id_detail, kode_barang, satuan, jumlah_keluar, qty_bonus, hpp_per_unit
                   FROM penjualan_detail
                  WHERE no_faktur = ?
                  FOR UPDATE`,
                [noFaktur]
            );


            // 3) Tidak boleh ada item yang sudah diretur
            if (items.length > 0) {
                const [returRows] = await conn.query(
                    `SELECT 1 FROM retur_detail WHERE id_detail_penjualan IN (?) LIMIT 1`,
                    [items.map((i) => i.id_detail)]
                );
                if (returRows.length > 0) {
                    alasan.push('Sudah pernah ada retur pada item di faktur ini.');
                }
            }

            // DITAMBAH: kalau ada alasan, tolak sekali dengan semua alasannya
            if (alasan.length > 0) {
                const e = new Error('Faktur tidak bisa dihapus.');
                e.alasan = alasan;
                throw e;
            }

            // 4) Hitung pcs yang dikembalikan per item (rasio wajib valid)
            const siap = [];
            for (const it of items) {
                const sat = await ambilSatuan(conn, it.kode_barang, it.satuan);
                if (!sat) {
                    throw tolak(409,
                        `Satuan "${it.satuan}" pada barang ${it.kode_barang} tidak lagi terdaftar, stok tidak bisa dikembalikan otomatis. Hubungi admin.`);
                }
                const qty = (Number(it.jumlah_keluar) || 0) + (Number(it.qty_bonus) || 0);
                const pcs = qty * sat.rasio;
                if (!Number.isSafeInteger(pcs) || pcs < 0) throw tolak(409, 'Data jumlah item tidak valid, hubungi admin.');
                siap.push({ ...it, sat, qty, pcs });
            }

            // 5) Kunci barang terurut (anti deadlock), snapshot stok awal
            const daftarKode = [...new Set(siap.map((s) => s.kode_barang))].sort();
            const saldo = new Map();
            if (daftarKode.length > 0) {
                const [stokRows] = await conn.query(
                    `SELECT kode_barang, stok_pcs FROM barang
                      WHERE kode_barang IN (?) ORDER BY kode_barang FOR UPDATE`,
                    [daftarKode]
                );
                for (const r of stokRows) saldo.set(r.kode_barang, Number(r.stok_pcs) || 0);
            }

            // 6) Kembalikan stok + catat log
            const logRows = [];
            for (const s of siap) {
                if (s.pcs <= 0) continue;
                if (!saldo.has(s.kode_barang)) {
                    console.warn(`[HAPUSFAKTUR] barang ${s.kode_barang} tidak ada di master, stok tidak dikembalikan`);
                    continue;
                }
                const stokAwal = saldo.get(s.kode_barang);
                await ubahStok(conn, s.kode_barang, s.pcs);
                saldo.set(s.kode_barang, stokAwal + s.pcs);

                const hpp = s.hpp_per_unit == null ? NaN : Number(s.hpp_per_unit);
                logRows.push(barisStokLog({
                    waktu, kode: s.kode_barang, stokAwal,
                    perubahanPcs: s.pcs, satuan: s.sat.nama, qtyInput: s.qty,
                    noFaktur, idDetail: s.id_detail, idAdmin,
                    keterangan: `Faktur ${noFaktur} dihapus/dibatalkan, stok dikembalikan`,
                    hppPerPcs: Number.isFinite(hpp) ? bulat4(hpp / s.sat.rasio) : null
                }));
            }
            if (logRows.length > 0) await conn.query(SQL_INSERT_STOK_LOG, [logRows]);

            // 7) Hapus detail lalu header
            await conn.query(`DELETE FROM penjualan_detail WHERE no_faktur = ?`, [noFaktur]);
            await conn.query(`DELETE FROM penjualan_header WHERE no_faktur = ?`, [noFaktur]);

            return { jumlah_item_dikembalikan: logRows.length };
        });

        return res.status(200).json({ message: 'Faktur berhasil dihapus dan stok dikembalikan', ...hasil });
    } catch (err) {
        // DITAMBAH: penolakan dengan daftar alasan
        if (err && Array.isArray(err.alasan)) {
            return res.status(409).json({ message: 'Faktur tidak bisa dihapus.', alasan: err.alasan });
        }
        // Faktur masih dirujuk tabel lain (mis. retur silang) -> foreign key DB menolak DELETE.
        if (err?.code === 'ER_ROW_IS_REFERENCED_2' || err?.code === 'ER_ROW_IS_REFERENCED') {
            return res.status(409).json({
                message: 'Faktur tidak bisa dihapus.',
                alasan: ['Ada retur dari faktur lain yang memotong piutang faktur ini'],
                saran: 'Batalkan dulu retur tersebut di menu Riwayat Retur, lalu hapus fakturnya lagi.'
            });
        }
        return kirimError(res, err, 'HAPUSFAKTUR');
    }
}




export async function ubahTglPengiriman(req, res) {
    try {
        const { no_faktur, tanggal_pengiriman } = req.body;

        if (!no_faktur || typeof no_faktur !== 'string') {
            return res.status(400).json({ message: 'no_faktur wajib diisi' });
        }
        if (typeof tanggal_pengiriman !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(tanggal_pengiriman)
            || Number.isNaN(new Date(tanggal_pengiriman).getTime())) {
            return res.status(400).json({ message: 'Format tanggal harus YYYY-MM-DD' });
        }

        const [result] = await db.query(
            'UPDATE penjualan_header SET tanggal_pengiriman = ? WHERE no_faktur = ?',
            [tanggal_pengiriman, no_faktur]
        );

        if (result.affectedRows === 0) {
            return res.status(404).json({ message: 'Faktur tidak ditemukan' });
        }

        return res.json({ message: 'Tanggal pengiriman berhasil diubah' });
    } catch (err) {
        console.error('ubahTglPengiriman error:', err);
        return res.status(500).json({ message: 'Terjadi kesalahan server' });
    }
}