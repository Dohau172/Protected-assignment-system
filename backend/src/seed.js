import { getDb, seedDatabase } from './db.js';

const db = await getDb();
const seeded = await seedDatabase(db);
console.log(seeded ? `Đã khởi tạo dữ liệu demo thành công (${db.dialect}).` : `CSDL đã có dữ liệu (${db.dialect}), bỏ qua bước seed.`);
await db.close();
