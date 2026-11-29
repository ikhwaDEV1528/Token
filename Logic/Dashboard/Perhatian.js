// controllers/PerluPerhatian.mjs
// Endpoint dashboard: hal-hal yang perlu ditindaklanjuti hari ini.
//   1. Piutang pelanggan yang sudah lewat jatuh tempo  -> perlu ditagih
//   2. Hutang supplier yang lewat / jatuh tempo <= 7 hari -> perlu dibayar
//   3. Stok barang aktif yang <= stok minimum           -> perlu direstok
//
// Route (contoh):
//   router.get("/perlu-perhatian", CekRequestAkses, GET_PERLU_PERHATIAN);
//   // dipakai FE sebagai: GET /SERVER_DASH/perlu-perhatian
//
// Tidak ada query string. Semua dihitung terhadap tanggal hari ini (WIB).
//
// Catatan angka:
//   - sisa_piutang / sisa_hutang sudah memperhitungkan pembayaran dan retur potong piutang/hutang,
//     dan bernilai tagihan (termasuk PPN jika ada).
//
// Index yang disarankan (opsional, supaya tetap cepat saat data membesar):
//   ALTER TABLE penjualan_header ADD INDEX idx_penjualan_jatuhtempo (jatuhtempo_faktur);
//   ALTER TABLE pembelian_header ADD INDEX idx_pembelian_jatuh_tempo (jatuh_tempo);

import { db } from "../../db.js"; // <- sesuaikan: harus mysql2/promise pool

const TZ = "Asia/Jakarta";
const HARI_KE_DEPAN = 7; // jendela hutang yang akan jatuh tempo
const BARIS_TERATAS = 3;

/* -------------------------------- Helper ---------------------------------- */

// Tanggal hari ini (YYYY-MM-DD) menurut WIB, tidak tergantung timezone server.
const hariIniWIB = () => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date());

const tambahHari = (ymd, n) => {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};

const angka = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
};

/* -------------------------------- Query ----------------------------------- */

// 1) Piutang lewat jatuh tempo (jatuh tempo SEBELUM hari ini dan masih ada sisa).
const ambilPiutang = async (hariIni) => {
  const [[ringkasan]] = await db.query(
    `SELECT
        COUNT(*)                         AS jumlah_faktur,
        COUNT(DISTINCT kode_pelanggan)   AS jumlah_pelanggan,
        COALESCE(SUM(sisa_piutang), 0)   AS total
       FROM penjualan_header
      WHERE sisa_piutang > 0
        AND jatuhtempo_faktur < ?`,
    [hariIni]
  );

  const [teratas] = await db.query(
    `SELECT
        h.kode_pelanggan,
        COALESCE(p.nama_pelanggan, h.kode_pelanggan)  AS nama_pelanggan,
        COUNT(*)                                      AS jumlah_faktur,
        SUM(h.sisa_piutang)                           AS total,
        DATEDIFF(?, MIN(h.jatuhtempo_faktur))         AS hari_telat
       FROM penjualan_header h
       LEFT JOIN pelanggan p ON p.kode_pelanggan = h.kode_pelanggan
      WHERE h.sisa_piutang > 0
        AND h.jatuhtempo_faktur < ?
      GROUP BY h.kode_pelanggan, p.nama_pelanggan
      ORDER BY total DESC, hari_telat DESC
      LIMIT ?`,
    [hariIni, hariIni, BARIS_TERATAS]
  );

  return {
    jumlah_faktur: angka(ringkasan?.jumlah_faktur),
    jumlah_pelanggan: angka(ringkasan?.jumlah_pelanggan),
    total: angka(ringkasan?.total),
    teratas: teratas.map((r) => ({
      kode_pelanggan: r.kode_pelanggan,
      nama_pelanggan: r.nama_pelanggan,
      jumlah_faktur: angka(r.jumlah_faktur),
      total: angka(r.total),
      hari_telat: angka(r.hari_telat),
    })),
  };
};

// 2) Hutang supplier: sudah lewat ATAU jatuh tempo dalam HARI_KE_DEPAN hari ke depan.
const ambilHutang = async (hariIni) => {
  const batas = tambahHari(hariIni, HARI_KE_DEPAN + 1); // eksklusif

  const [[ringkasan]] = await db.query(
    `SELECT
        COUNT(*)                                                      AS jumlah_faktur,
        COALESCE(SUM(sisa_hutang), 0)                                 AS total,
        COALESCE(SUM(CASE WHEN jatuh_tempo < ? THEN 1 ELSE 0 END), 0) AS jumlah_lewat
       FROM pembelian_header
      WHERE sisa_hutang > 0
        AND jatuh_tempo IS NOT NULL
        AND jatuh_tempo < ?`,
    [hariIni, batas]
  );

  const [teratas] = await db.query(
    `SELECT
        nama_supplier,
        COUNT(*)                                          AS jumlah_faktur,
        SUM(sisa_hutang)                                  AS total,
        DATE_FORMAT(MIN(jatuh_tempo), '%Y-%m-%d')         AS jatuh_tempo,
        DATEDIFF(?, MIN(jatuh_tempo))                     AS hari
       FROM pembelian_header
      WHERE sisa_hutang > 0
        AND jatuh_tempo IS NOT NULL
        AND jatuh_tempo < ?
      GROUP BY supplier_id, nama_supplier
      ORDER BY MIN(jatuh_tempo) ASC, total DESC
      LIMIT ?`,
    [hariIni, batas, BARIS_TERATAS]
  );

  return {
    jumlah_faktur: angka(ringkasan?.jumlah_faktur),
    jumlah_lewat: angka(ringkasan?.jumlah_lewat),
    total: angka(ringkasan?.total),
    hari_ke_depan: HARI_KE_DEPAN,
    teratas: teratas.map((r) => ({
      nama_supplier: r.nama_supplier ?? "-",
      jumlah_faktur: angka(r.jumlah_faktur),
      total: angka(r.total),
      jatuh_tempo: r.jatuh_tempo,
      hari: angka(r.hari), // > 0 telat, 0 hari ini, < 0 masih ada waktu
    })),
  };
};

// 3) Stok menipis / habis: barang aktif dengan stok_pcs <= stok_min.
const ambilStok = async () => {
  const [[ringkasan]] = await db.query(
    `SELECT
        COUNT(*)                                                 AS jumlah,
        COALESCE(SUM(CASE WHEN stok_pcs <= 0 THEN 1 ELSE 0 END), 0) AS jumlah_habis
       FROM barang
      WHERE COALESCE(is_active, 1) = 1
        AND stok_pcs <= stok_min`
  );

  const [teratas] = await db.query(
    `SELECT kode_barang, nama_barang, stok_pcs, stok_min
       FROM barang
      WHERE COALESCE(is_active, 1) = 1
        AND stok_pcs <= stok_min
      ORDER BY stok_pcs ASC, nama_barang ASC
      LIMIT ?`,
    [BARIS_TERATAS]
  );

  return {
    jumlah: angka(ringkasan?.jumlah),
    jumlah_habis: angka(ringkasan?.jumlah_habis),
    teratas: teratas.map((r) => ({
      kode_barang: r.kode_barang,
      nama_barang: r.nama_barang,
      stok_pcs: angka(r.stok_pcs),
      stok_min: angka(r.stok_min),
    })),
  };
};

/* ------------------------------- Controller ------------------------------- */

export const GET_PERLU_PERHATIAN = async (req, res) => {
  try {
    const hariIni = hariIniWIB();

    const [piutang, hutang, stok] = await Promise.all([
      ambilPiutang(hariIni),
      ambilHutang(hariIni),
      ambilStok(),
    ]);

    res.set("Cache-Control", "no-store");
    return res.status(200).json({
      success: true,
      data: { tanggal: hariIni, piutang, hutang, stok },
    });
  } catch (error) {
    console.error("[GET_PERLU_PERHATIAN]", error);
    return res.status(500).json({
      success: false,
      message: "Terjadi kesalahan pada server saat memuat data perlu perhatian.",
    });
  }
};
