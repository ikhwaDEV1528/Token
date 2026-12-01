import { GET_DASHBOARD_MONITORING } from "../../Logic/Dashboard/Dashboard.js";
import { CekRequestAkses } from "../../middleware/Token/cek_request_akses.js";
import express from "express";
import { Cheking_token_role } from "../../middleware/Token/cek_token&akses.js";
import { doubleCsrfProtection } from "../../configurasiCrsf.js";
import { GET_BARANG_TERLARIS} from "../../Logic/Dashboard/BarangTerlaris.js";
import { GET_PERLU_PERHATIAN } from "../../Logic/Dashboard/Perhatian.js";
import { GET_TOP_PENJUALAN } from "../../Logic/Dashboard/TopPenjualan.js";


const Dashboard = express.Router()

Dashboard.get("/monitoring", CekRequestAkses, doubleCsrfProtection , GET_DASHBOARD_MONITORING);
Dashboard.get("/barang-terlaris", CekRequestAkses, GET_BARANG_TERLARIS);
Dashboard.get("/perlu-perhatian", CekRequestAkses, GET_PERLU_PERHATIAN);
Dashboard.get("/top-penjualan", CekRequestAkses, GET_TOP_PENJUALAN)

export default Dashboard