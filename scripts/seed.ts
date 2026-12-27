import { openDb, seedCatalogue } from "../server/db.js";

const db = await openDb();
await seedCatalogue(db, true);
console.log("Seeded 120 restaurants and 3,000 dishes.");
await db.close();
