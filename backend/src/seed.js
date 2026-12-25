import { getDb, seedDatabase } from './db.js';

const db = getDb();
const seeded = seedDatabase(db);
console.log(seeded ? 'Đã khởi tạo dữ liệu demo thành công.' : 'CSDL đã có dữ liệu, bỏ qua bước seed.');
