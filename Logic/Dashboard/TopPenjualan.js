// controllers/TopPenjualan.mjs
// Endpoint dashboard: top pelanggan atau top sales berdasarkan omzet per periode.
//
// Route (contoh):
//   router.get("/top-penjualan", CekRequestAkses, GET_TOP_PENJUALAN);
//   // dipakai FE sebagai: GET /SERVER_DASH/top-penjualan?periode=7_hari&mode=pelanggan
//
// Query string:
//   ?periode=hari_ini | 7_hari | 30_hari   (default: hari_ini)
//   ?mode=pelanggan | sales                (default: pelanggan)
//   ?limit=1..10                           (default: 5)
//
// Aturan angka (konsisten dengan dashboard monitoring):
//   - Omzet = DPP faktur (tanpa PPN), dihitung di penjualan_header.tanggal_pengiriman.
//   - Retur dikurangkan dari pelanggan / sales FAKTUR ASAL-nya (lewat retur_detail.id_detail_penjualan),
//     dihitung di retur_header.tanggal_retur.
//   - "persen" = porsi omzet terhadap total omzet bersih seluruh penjualan di periode itu.
//
// Index yang disarankan (opsional):
//   ALTER TABLE retur_header ADD INDEX idx_retur_tanggal_retur (tanggal_retur);

import { db } from "../../db.js"; // <- sesuaikan: harus mysql2/promise pool

const TZ = "Asia/Jakarta";

const PERIODE = {
  hari_ini: { hari: 1, label: "Hari Ini" },
  "7_hari": { hari: 7, label: "7 Hari Terakhir" },
  "30_hari": { hari: 30, label: "30 Hari Terakhir" },
};

// Nominal murni = dpp_total (di luar PPN). Fallback ke total_harga untuk data lama.
const NOMINAL = "IF(COALESCE(dpp_total, 0) > 0, dpp_total, COALESCE(total_harga, 0))";

// Konfigurasi statis (BUKAN input user) sehingga aman dipakai di template SQL.
const MODE = {
  pelanggan: {
    kunci: "h.kode_pelanggan",
    nama: "COALESCE(p.nama_pelanggan, j.kunci)",
    joinNama: "LEFT JOIN pelanggan p ON p.kode_pelanggan = j.kunci",
  },
  sales: {
    kunci: "COALESCE(NULLIF(TRIM(h.sales), ''), 'Tanpa sales')",
    nama: "j.kunci",
    joinNama: "",
  },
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

export const GET_TOP_PENJUALAN = async (req, res) => {
  try {
    const kunciPeriode = String(req.query.periode ?? "hari_ini");
    const periode = PERIODE[kunciPeriode];
    if (!periode) {
      return res.status(400).json({
        success: false,
        message: "Periode tidak valid. Gunakan: hari_ini, 7_hari, atau 30_hari.",
      });
    }

    const kunciMode = String(req.query.mode ?? "pelanggan");
    const mode = MODE[kunciMode];
    if (!mode) {
      return res.status(400).json({
        success: false,
        message: "Mode tidak valid. Gunakan: pelanggan atau sales.",
      });
    }

    const limitMentah = Number.parseInt(req.query.limit, 10);
    const limit = Number.isInteger(limitMentah)
      ? Math.min(Math.max(limitMentah, 1), LIMIT_MAKS)
      : LIMIT_DEFAULT;

    const hariIni = hariIniWIB();
    const dari = tambahHari(hariIni, -(periode.hari - 1)); // inklusif
    const sampai = tambahHari(hariIni, 1); // eksklusif

    const [[baris], [[totalFaktur]], [[totalRetur]]] = await Promise.all([
      // Top N pelanggan / sales (omzet bersih = faktur - retur).
      db.query(
        `SELECT
            j.kunci,
            ${mode.nama}                              AS nama,
            j.jumlah_faktur,
            (j.omzet - COALESCE(r.omzet, 0))          AS omzet
           FROM (
                SELECT
                    ${mode.kunci}          AS kunci,
                    COUNT(*)               AS jumlah_faktur,
                    SUM(${NOMINAL})        AS omzet
                  FROM penjualan_header h
                 WHERE h.tanggal_pengiriman >= ? AND h.tanggal_pengiriman < ?
                 GROUP BY kunci
           ) j
           LEFT JOIN (
                SELECT
                    ${mode.kunci}              AS kunci,
                    SUM(rd.subtotal_retur)     AS omzet
                  FROM retur_detail rd
                  JOIN retur_header rh     ON rh.id = rd.retur_id
                  JOIN penjualan_detail pd ON pd.id_detail = rd.id_detail_penjualan
                  JOIN penjualan_header h  ON h.no_faktur = pd.no_faktur
                 WHERE rh.tanggal_retur >= ? AND rh.tanggal_retur < ?
                 GROUP BY kunci
           ) r ON r.kunci = j.kunci
           ${mode.joinNama}
          HAVING omzet > 0
          ORDER BY omzet DESC, j.jumlah_faktur DESC
          LIMIT ?`,
        [dari, sampai, dari, sampai, limit]
      ),

      // Total omzet faktur seluruh penjualan di periode (penyebut persen).
      db.query(
        `SELECT COALESCE(SUM(${NOMINAL}), 0) AS total
           FROM penjualan_header
          WHERE tanggal_pengiriman >= ? AND tanggal_pengiriman < ?`,
        [dari, sampai]
      ),

      // Total retur seluruh penjualan di periode.
      db.query(
        `SELECT COALESCE(SUM(rd.subtotal_retur), 0) AS total
           FROM retur_detail rd
           JOIN retur_header rh ON rh.id = rd.retur_id
          WHERE rh.tanggal_retur >= ? AND rh.tanggal_retur < ?`,
        [dari, sampai]
      ),
    ]);

    const total = angka(angka(totalFaktur?.total) - angka(totalRetur?.total));

    const items = baris.map((r, i) => {
      const omzet = angka(r.omzet);
      return {
        peringkat: i + 1,
        kunci: r.kunci,
        nama: r.nama,
        jumlah_faktur: angka(r.jumlah_faktur),
        omzet,
        persen: total > 0 ? Math.round((omzet / total) * 1000) / 10 : null,
      };
    });

    res.set("Cache-Control", "no-store");
    return res.status(200).json({
      success: true,
      data: {
        periode: {
          kunci: kunciPeriode,
          label: periode.label,
          hari: periode.hari,
          dari,
          sampai: hariIni,
        },
        mode: kunciMode,
        total,
        items,
      },
    });
  } catch (error) {
    console.error("[GET_TOP_PENJUALAN]", error);
    return res.status(500).json({
      success: false,
      message: "Terjadi kesalahan pada server saat memuat top penjualan.",
    });
  }
};
