// PAKE INI KALO ERROR AUTH//
// import jwt from 'jsonwebtoken';
// import dotenv from 'dotenv';

// dotenv.config();

// // Tanpa fallback hardcoded. Kalau env kosong, server langsung gagal start.
// const JWT_SECRET =  process.env.RAHASIA;

// if (!JWT_SECRET) {
//     throw new Error('JWT_SECRET belum di-set di environment variable!');
// }

// export function CekRequestAkses(req, res, next) {
//     const accses_token = req.cookies?.accses_token;
//     const refresh_token = req.cookies?.refresh_token;

//     // Yang wajib cuma refresh token. Access token boleh hilang
//     // (browser menghapus cookie yang sudah lewat maxAge-nya).
//     if (!refresh_token) {
//         console.log('Silahkan login kembali!')
//         return res.status(401).json({
//             message: 'Silahkan login kembali!',
//             navigasi: '/'
//         });
//     }

//     let decode_refresh_token;
//     try {
//         // Tanpa ignoreExpiration: refresh token expired / palsu -> throw
//         decode_refresh_token = jwt.verify(refresh_token, JWT_SECRET, { algorithms: ['HS256'] });
//     } catch (err) {
//         console.log('Sesio berkahir')
//         return res.status(401).json({
//             message: 'Sesi berakhir, silahkan login kembali!',
//             navigasi: '/'
//         });
//     }

//     if (decode_refresh_token.role !== 'Admin') {
//         console.log('Anda bukan admin')
//         return res.status(403).json({
//             message: 'Anda bukan admin, silahkan login kembali!',
//             navigasi: '/'
//         });
//     }

//     // Access token masih valid dan cocok dengan refresh token -> lanjut
//     if (accses_token) {
//         try {
//             const decode_accses_token = jwt.verify(accses_token, JWT_SECRET, { algorithms: ['HS256'] });

//             if (
//                 decode_accses_token.role === 'Admin' &&
//                 decode_accses_token.id_admin === decode_refresh_token.id_admin
//             ) {
//                 req.id_admin = decode_accses_token.id_admin;
//                 return next();
//             }
//         } catch (err) {
//             // expired / tidak valid -> jatuh ke penerbitan token baru di bawah
//         }
//     }

//     // Access token hilang / expired, refresh token masih valid -> terbitkan baru
//     const Payload_Baru = {
//         username: decode_refresh_token.username,
//         role: decode_refresh_token.role,
//         id_admin: decode_refresh_token.id_admin
//     };

//     const Token_Accses_Baru = jwt.sign(Payload_Baru, JWT_SECRET, { expiresIn: '10m' });

//     res.cookie('accses_token', Token_Accses_Baru, {
//         httpOnly: true,
//         secure: true, // TODO: ganti true saat production (HTTPS)
//         sameSite: 'lax',
//         maxAge: 10 * 60 * 1000,
//         path: '/'
//     });

//     req.id_admin = decode_refresh_token.id_admin;
//     return next();
// }



import jwt from 'jsonwebtoken';
import dotenv from 'dotenv';
import { db } from '../../db.js'; // SESUAIKAN PATH dengan lokasi file ini

dotenv.config();

const JWT_SECRET = process.env.RAHASIA;

if (!JWT_SECRET) {
  throw new Error('RAHASIA belum di-set di environment variable!');
}

export async function CekRequestAkses(req, res, next) {
  const accses_token = req.cookies?.accses_token;
  const refresh_token = req.cookies?.refresh_token;

  if (!refresh_token) {
    return res.status(401).json({
      message: 'Silahkan login kembali!',
      navigasi: '/'
    });
  }

  try {
    let refresh;
    try {
      refresh = jwt.verify(refresh_token, JWT_SECRET, { algorithms: ['HS256'] });
    } catch (_) {
      return res.status(401).json({
        message: 'Sesi berakhir, silahkan login kembali!',
        navigasi: '/'
      });
    }

    if (refresh.type !== 'refresh') {
      return res.status(401).json({
        message: 'Token tidak valid, silahkan login kembali!',
        navigasi: '/'
      });
    }

    const [rows] = await db.query(
      'SELECT id_admin, username, role, token_version FROM admin WHERE id_admin = ?',
      [refresh.id_admin]
    );

    if (rows.length === 0 || rows[0].token_version !== refresh.token_version) {
      return res.status(401).json({
        message: 'Sesi dicabut, silahkan login kembali!',
        navigasi: '/'
      });
    }

    const admin = rows[0];

    if (admin.role !== 'Admin') {
      return res.status(403).json({
        message: 'Anda bukan admin, silahkan login kembali!',
        navigasi: '/'
      });
    }

    if (accses_token) {
      try {
        const acc = jwt.verify(accses_token, JWT_SECRET, { algorithms: ['HS256'] });
        if (
          acc.type === 'access' &&
          acc.id_admin === admin.id_admin &&
          acc.token_version === admin.token_version
        ) {
          req.id_admin = admin.id_admin;
          return next();
        }
      } catch (_) {
        // expired / tidak valid -> terbitkan baru di bawah
      }
    }

    const baru = jwt.sign(
      {
        id_admin: admin.id_admin,
        username: admin.username,
        role: admin.role,
        token_version: admin.token_version,
        type: 'access'
      },
      JWT_SECRET,
      { expiresIn: '10m' }
    );

    res.cookie('accses_token', baru, {
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      maxAge: 10 * 60 * 1000,
      path: '/'
    });

    req.id_admin = admin.id_admin;
    return next();

  } catch (err) {
    console.error('Error middleware auth:', err.message);
    return res.status(500).json({ message: 'Terjadi kesalahan pada server!' });
  }
}