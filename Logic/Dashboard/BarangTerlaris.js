// controllers/BarangTerlaris.mjs
// Endpoint dashboard: barang terlaris (top barang per periode).
//
// Route (contoh):
//   router.get("/barang-terlaris", CekRequestAkses, GET_BARANG_TERLARIS);
//   // dipakai FE sebagai: GET /SERVER_DASH/barang-terlaris?periode=7_hari&urut=omzet
//
// Query string:
//   ?periode=hari_ini | 7_hari | 30_hari   (default: hari_ini)
//   ?urut=omzet | qty                      (default: omzet)
//   ?limit=1..10                           (default: 5)
//
// Aturan angka (konsisten dengan dashboard monitoring):
//   - Faktur dihitung di penjualan_header.tanggal_pengiriman.
//   - Retur dihitung di retur_header.tanggal_retur dan DIKURANGKAN dari barangnya.
//   - Jumlah dinormalkan ke PCS (jumlah_keluar x rasio_ke_pcs), jadi 1 karton != 1 pcs.
//   - Barang bonus (qty_bonus) TIDAK dihitung sebagai terjual.
//
// Index yang disarankan:
//   ALTER TABLE retur_header ADD INDEX idx_retur_tanggal_retur (tanggal_retur);
//   (penjualan_detail.no_faktur / kode_barang dan penjualan_header.tanggal_pengiriman sudah berindex)

import { db } from "../../db.js"; // <- sesuaikan: harus mysql2/promise pool

const TZ = "Asia/Jakarta";

const PERIODE = {
  hari_ini: { hari: 1, label: "Hari Ini" },
  "7_hari": { hari: 7, label: "7 Hari Terakhir" },
  "30_hari": { hari: 30, label: "30 Hari Terakhir" },
};

// Whitelist urutan (BUKAN input user yang masuk ke SQL).
const URUTAN = {
  omzet: "omzet DESC, qty_pcs DESC, nama_barang ASC",
  qty: "qty_pcs DESC, omzet DESC, nama_barang ASC",
};

const LIMIT_DEFAULT = 5;
const LIMIT_MAKS = 10;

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

/* ------------------------------- Controller ------------------------------- */

export const GET_BARANG_TERLARIS = async (req, res) => {
  try {
    const kunci = String(req.query.periode ?? "hari_ini");
    const periode = PERIODE[kunci];
    if (!periode) {
      return res.status(400).json({
        success: false,
        message: "Periode tidak valid. Gunakan: hari_ini, 7_hari, atau 30_hari.",
      });
    }

    const urut = String(req.query.urut ?? "omzet");
    if (!URUTAN[urut]) {
      return res.status(400).json({
        success: false,
        message: "Urutan tidak valid. Gunakan: omzet atau qty.",
      });
    }

    const limitMentah = Number.parseInt(req.query.limit, 10);
    const limit = Number.isInteger(limitMentah)
      ? Math.min(Math.max(limitMentah, 1), LIMIT_MAKS)
      : LIMIT_DEFAULT;

    const hariIni = hariIniWIB();
    const dari = tambahHari(hariIni, -(periode.hari - 1)); // inklusif
    const sampai = tambahHari(hariIni, 1); // eksklusif

    const [rows] = await db.query(
      `SELECT
          j.kode_barang,
          COALESCE(b.nama_barang, j.kode_barang)  AS nama_barang,
          (j.qty_pcs - COALESCE(r.qty_pcs, 0))    AS qty_pcs,
          (j.omzet   - COALESCE(r.omzet, 0))      AS omzet
         FROM (
              SELECT
                  d.kode_barang,
                  SUM(d.jumlah_keluar * COALESCE(bs.rasio_ke_pcs, 1)) AS qty_pcs,
                  SUM(d.total_harga)                                  AS omzet
                FROM penjualan_detail d
                JOIN penjualan_header h ON h.no_faktur = d.no_faktur
                LEFT JOIN (
                     SELECT kode_barang, nama_satuan, MAX(rasio_ke_pcs) AS rasio_ke_pcs
                       FROM barang_satuan
                      GROUP BY kode_barang, nama_satuan
                ) bs ON bs.kode_barang = d.kode_barang AND bs.nama_satuan = d.satuan
               WHERE h.tanggal_pengiriman >= ? AND h.tanggal_pengiriman < ?
               GROUP BY d.kode_barang
         ) j
         LEFT JOIN (
              SELECT
                  rd.kode_barang,
                  SUM(rd.qty_total_pcs)   AS qty_pcs,
                  SUM(rd.subtotal_retur)  AS omzet
                FROM retur_detail rd
                JOIN retur_header rh ON rh.id = rd.retur_id
               WHERE rh.tanggal_retur >= ? AND rh.tanggal_retur < ?
               GROUP BY rd.kode_barang
         ) r ON r.kode_barang = j.kode_barang
         LEFT JOIN barang b ON b.kode_barang = j.kode_barang
        HAVING qty_pcs > 0
        ORDER BY ${URUTAN[urut]}
        LIMIT ?`,
      [dari, sampai, dari, sampai, limit]
    );

    const items = rows.map((r, i) => ({
      peringkat: i + 1,
      kode_barang: r.kode_barang,
      nama_barang: r.nama_barang,
      qty_pcs: angka(r.qty_pcs),
      omzet: angka(r.omzet),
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
        urut,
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
