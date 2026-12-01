// controllers/BarangTerlaris.mjs
// Endpoint dashboard: barang terlaris (top 5 barang yang paling sering keluar per periode).
//
// Route (contoh):
//   router.get("/barang-terlaris", CekRequestAkses, GET_BARANG_TERLARIS);
//   // dipakai FE sebagai: GET /SERVER_DASH/barang-terlaris?periode=7_hari
//
// Query string:
//   ?periode=hari_ini | 7_hari | 30_hari   (default: hari_ini)
//   ?limit=1..5                            (default: 5)
//
// Definisi "terlaris":
//   Barang yang paling sering KELUAR, yaitu muncul di paling banyak faktur
//   pada rentang tanggal terpilih (penjualan_header.tanggal_pengiriman).
//   - Tidak melihat harga/omzet.
//   - Tidak melihat rasio / satuan (1 karton dan 1 pcs sama-sama dihitung 1 kali keluar).
//   - Retur tidak mempengaruhi peringkat.
//   - Baris bonus murni (jumlah_keluar = 0) tidak dihitung.
//   - Seri: dipecah dengan total jumlah_keluar, lalu kode_barang (urutan stabil).
//
// Index yang disarankan (jalankan sekali):
//   ALTER TABLE penjualan_header ADD INDEX idx_ph_tgl_kirim_faktur (tanggal_pengiriman, no_faktur);
//   ALTER TABLE penjualan_detail ADD INDEX idx_pd_faktur_barang (no_faktur, kode_barang);
//   (barang.kode_barang diasumsikan PRIMARY KEY)

import { db } from "../../db.js"; // <- sesuaikan: harus mysql2/promise pool

const TZ = "Asia/Jakarta";

const PERIODE = Object.freeze({
  hari_ini: { hari: 1, label: "Hari Ini" },
  "7_hari": { hari: 7, label: "7 Hari Terakhir" },
  "30_hari": { hari: 30, label: "30 Hari Terakhir" },
});

const LIMIT_DEFAULT = 5;
const LIMIT_MAKS = 5;

/* -------------------------------- Helper ---------------------------------- */

// Tanggal hari ini (YYYY-MM-DD) menurut WIB, tidak tergantung timezone server.
const hariIniWIB = () => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date());

const tambahHari = (ymd, n) => {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};

const bacaLimit = (mentah) => {
  const n = Number.parseInt(mentah, 10);
  return Number.isInteger(n) ? Math.min(Math.max(n, 1), LIMIT_MAKS) : LIMIT_DEFAULT;
};

/* ------------------------------- Controller ------------------------------- */

export const GET_BARANG_TERLARIS = async (req, res) => {
  try {
    const kunci = String(req.query.periode ?? "hari_ini");
    const periode = Object.hasOwn(PERIODE, kunci) ? PERIODE[kunci] : null;
    if (!periode) {
      return res.status(400).json({
        success: false,
        message: "Periode tidak valid. Gunakan: hari_ini, 7_hari, atau 30_hari.",
      });
    }

    const limit = bacaLimit(req.query.limit);

    const hariIni = hariIniWIB();
    const dari = tambahHari(hariIni, -(periode.hari - 1)); // inklusif
    const sampai = tambahHari(hariIni, 1); // eksklusif

    // Agregasi + LIMIT dilakukan di subquery, lalu JOIN ke tabel barang
    // hanya untuk <= 5 baris hasil (hemat dibanding JOIN sebelum GROUP BY).
    const [rows] = await db.query(
      `SELECT
          t.kode_barang,
          COALESCE(b.nama_barang, t.kode_barang) AS nama_barang,
          t.frekuensi
         FROM (
              SELECT
                  d.kode_barang,
                  COUNT(DISTINCT d.no_faktur) AS frekuensi,
                  SUM(d.jumlah_keluar)        AS total_keluar
                FROM penjualan_header h
                JOIN penjualan_detail d ON d.no_faktur = h.no_faktur
               WHERE h.tanggal_pengiriman >= ?
                 AND h.tanggal_pengiriman <  ?
                 AND d.jumlah_keluar > 0
               GROUP BY d.kode_barang
               ORDER BY frekuensi DESC, total_keluar DESC, d.kode_barang ASC
               LIMIT ?
         ) t
         LEFT JOIN barang b ON b.kode_barang = t.kode_barang
        ORDER BY t.frekuensi DESC, t.total_keluar DESC, t.kode_barang ASC`,
      [dari, sampai, limit]
    );

    const items = rows.map((r, i) => ({
      peringkat: i + 1,
      kode_barang: r.kode_barang,
      nama_barang: r.nama_barang,
      frekuensi: Number(r.frekuensi) || 0, // berapa kali barang keluar (jumlah faktur)
    }));

    res.set("Cache-Control", "no-store");
    return res.status(200).json({
      success: true,
      data: {
        periode: {
          kunci,
          label: periode.label,
          hari: periode.hari,
          dari,
          sampai: hariIni,
        },
        items,
      },
    });
  } catch (error) {
    console.error("[GET_BARANG_TERLARIS]", error);
    return res.status(500).json({
      success: false,
      message: "Terjadi kesalahan pada server saat memuat barang terlaris.",
    });
  }
};
