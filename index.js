// Vercel永久免费版：业委会选举小程序后端
// 适配：你的现有数据库表(user/user_face/vote_record)+百度云BOS+百度人脸识别
// 无需修改代码，仅在Vercel配置环境变量即可
const axios = require('axios');
const mysql = require('mysql2/promise');
const crypto = require('crypto');
const Bce = require('bce-sdk-js'); // 百度BOS SDK

// 全局缓存百度人脸识别Token（有效期30天，避免重复调用）
let BAIDU_FACE_TOKEN = '';
let TOKEN_EXPIRE_TIME = 0;

// 1. MySQL数据库连接池（适配你的现有库，直接用）
const dbPool = mysql.createPool({
  host: process.env.DB_HOST,
  port: process.env.DB_PORT || 3306,
  user: process.env.DB_USER,
  password: process.env.DB_PWD,
  database: process.env.DB_NAME,
  waitForConnections: true,
  connectionLimit: 10, // 小社区完全够用
  queueLimit: 0,
  connectTimeout: 5000,
  charset: 'utf8mb4'
});

// 2. 初始化百度BOS客户端（纯百度云，存人脸照片）
const bosClient = new Bce.BosClient({
  endpoint: `http://${process.env.BD_BOS_REGION}.bcebos.com`,
  credentials: {
    ak: process.env.BD_BOS_ACCESS_KEY,
    sk: process.env.BD_BOS_SECRET_KEY
  }
});

// 3. 获取百度人脸识别Token（后端中转，隐藏你的AK/SK）
async function getBaiduFaceToken() {
  if (BAIDU_FACE_TOKEN && Date.now() < TOKEN_EXPIRE_TIME) return BAIDU_FACE_TOKEN;
  const res = await axios.get('https://aip.baidubce.com/oauth/2.0/token', {
    params: {
      grant_type: 'client_credentials',
      client_id: process.env.BD_FACE_API_KEY,
      client_secret: process.env.BD_FACE_SEC_KEY
    }
  });
  BAIDU_FACE_TOKEN = res.data.access_token;
  TOKEN_EXPIRE_TIME = Date.now() + (res.data.expires_in - 3600) * 1000; // 提前1小时过期
  return BAIDU_FACE_TOKEN;
}

// 4. 百度人脸核验+活体检测（个人版免费，防止照片代刷）
async function faceVerify(faceBase64) {
  const token = await getBaiduFaceToken();
  const res = await axios.post(`https://aip.baidubce.com/rest/2.0/face/v3/faceverify?access_token=${token}`, {
    image: faceBase64,
    image_type: 'BASE64',
    liveness_control: 'LOW'
  }, { headers: { 'Content-Type': 'application/json' } });
  return res.data;
}

// 5. 上传人脸照片到百度BOS（5GB免费存储，私有路径）
async function uploadFaceToBOS(faceBase64, roomNo) {
  const buffer = Buffer.from(faceBase64, 'base64');
  const fileName = `face/${roomNo}_${Date.now()}.jpg`; // 房号+时间戳，避免重名
  await bosClient.putObject(process.env.BD_BOS_BUCKET, fileName, buffer, {
    'Content-Type': 'image/jpeg'
  });
  return fileName; // 返回BOS上的人脸路径
}

// 6. 投票防刷校验（适配你的user/vote_record表，核心逻辑）
async function voteCheck(roomNo, openid) {
  // 校验1：该房号/Openid是否已投过票（你的vote_record表）
  const [voteRows] = await dbPool.execute('SELECT * FROM vote_record WHERE room_no = ? OR openid = ?', [roomNo, openid]);
  if (voteRows.length > 0) return { success: false, msg: '你已投票，禁止重复投票' };
  // 校验2：该房号是否是小区业主（你的user表）
  const [userRows] = await dbPool.execute('SELECT id FROM user WHERE room_no = ?', [roomNo]);
  if (userRows.length === 0) return { success: false, msg: '非本小区业主，无投票权限' };
  return { success: true, msg: '校验通过，可投票', userId: userRows[0].id };
}

// 7. 人脸核验+投票+绑定人脸（适配你的user_face表，一步完成）
async function faceVerifyAndVote(roomNo, openid, candidate, faceBase64) {
  // 先做投票权限校验
  const checkRes = await voteCheck(roomNo, openid);
  if (!checkRes.success) return checkRes;
  const userId = checkRes.userId; // 获取业主ID（你的user表id）
  
  // 人脸核验
  const faceRes = await faceVerify(faceBase64);
  if (faceRes.error_code !== 0) return { success: false, msg: '人脸核验失败：' + faceRes.error_msg };
  
  // 上传人脸到百度BOS
  const faceBosPath = await uploadFaceToBOS(faceBase64, roomNo);
  
  // 绑定人脸到你的user_face表
  await dbPool.execute('INSERT INTO user_face (user_id, face_path, create_time) VALUES (?, ?, NOW())', [userId, faceBosPath]);
  
  // 记录投票到你的vote_record表
  await dbPool.execute('INSERT INTO vote_record (room_no, openid, candidate, vote_time) VALUES (?, ?, ?, NOW())', [roomNo, openid, candidate]);
  
  return { success: true, msg: '人脸核验通过，投票成功！' };
}

// ✅ Vercel标准入口（固定写法，不用改）
exports.default = async (req, res) => {
  // 只允许POST请求（小程序前端统一用POST）
  if (req.method !== 'POST') {
    return res.status(405).json({ code: 405, msg: '仅支持POST请求' });
  }
  try {
    const { action, data } = req.body;
    // 接口分发（适配小程序前端调用）
    switch (action) {
      case 'faceVerifyAndVote':
        const result = await faceVerifyAndVote(data.roomNo, data.openid, data.candidate, data.faceBase64);
        return res.json(result.success ? { code: 200, data: result } : { code: 400, msg: result.msg });
      case 'voteCheck':
        const checkRes = await voteCheck(data.roomNo, data.openid);
        return res.json(checkRes.success ? { code: 200, data: checkRes } : { code: 400, msg: checkRes.msg });
      default:
        return res.json({ code: 404, msg: '接口不存在' });
    }
  } catch (err) {
    console.error('后端运行错误：', err);
    return res.status(500).json({ code: 500, msg: '服务器内部错误' });
  }
};
