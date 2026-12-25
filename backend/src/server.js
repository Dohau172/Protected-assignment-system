import { CONFIG } from './config.js';
import { createApp } from './app.js';

const { server, db } = await createApp();

server.listen(CONFIG.PORT, CONFIG.HOST, () => {
  console.log('=======================================================');
  console.log(` Protected Assignment System v${CONFIG.APP_VERSION}`);
  console.log(` Web Portal : http://${CONFIG.HOST}:${CONFIG.PORT}`);
  console.log(` API Base   : http://${CONFIG.HOST}:${CONFIG.PORT}/api/v1`);
  console.log(` DB Dialect : ${db.dialect}${db.dialect === 'sqlite' ? ` (${CONFIG.DB_PATH})` : ' (DATABASE_URL)'}`);
  console.log('-------------------------------------------------------');
  console.log(' Tai khoan demo (mat khau chung: Demo@123):');
  console.log('   Student         : sv1@edu.vn, sv2@edu.vn');
  console.log('   Lecturer        : gv1@edu.vn (SE101), gv2@edu.vn (MA201)');
  console.log('   Admin thuong    : admin1@edu.vn');
  console.log('   Admin cap cao 1 : superadmin1@edu.vn (canApprove*)');
  console.log('   Admin cap cao 2 : superadmin2@edu.vn (canApprove*)');
  console.log('=======================================================');
});
