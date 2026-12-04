

// KALO BERMASALAH MAKE INI //

// export function Logout (req , res)  {
        
//    res.clearCookie('refresh_token', {
//     httpOnly: true,
//     secure: true,
//     sameSite: 'lax',
//     path:'/'
//   });

//   res.clearCookie('accses_token', {
//     httpOnly: true,
//     secure: true,
//     sameSite: 'lax',
//     path:'/'
//   });

//   res.status(200).json({
//     message:'Berhasil Logout!',
//     status:200,
//     navigasi:'/'
//   })
// }




import jwt from 'jsonwebtoken';
import dotenv from 'dotenv';
import { db } from '../../db.js';

dotenv.config();

export async function Logout(req, res) {
  const refresh_token = req.cookies?.refresh_token;

  if (refresh_token) {
    try {
      const decoded = jwt.verify(refresh_token, process.env.RAHASIA, {
        algorithms: ['HS256'],
        ignoreExpiration: true
      });

      if (decoded.type === 'refresh' && decoded.id_admin) {
        await db.query(
          'UPDATE admin SET token_version = token_version + 1 WHERE id_admin = ?',
          [decoded.id_admin]
        );
      }
    } catch (_) {
      // token rusak / DB error: tetap lanjut hapus cookie
    }
  }

  const opts = { httpOnly: true, secure: true, sameSite: 'lax', path: '/' };
  res.clearCookie('refresh_token', opts);
  res.clearCookie('accses_token', opts);

  return res.status(200).json({
    message: 'Berhasil Logout!',
    status: 200,
    navigasi: '/'
  });
}


