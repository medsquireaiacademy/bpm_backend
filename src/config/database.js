const dns = require('dns');
const mongoose = require('mongoose');
const { MONGODB_URI, MONGODB_DB_NAME } = require('./env');

const connectDatabase = async () => {
  mongoose.set('strictQuery', true);
  const options = {
    serverSelectionTimeoutMS: 15000,
    autoIndex: true
  };
  if (MONGODB_DB_NAME) {
    options.dbName = MONGODB_DB_NAME;
  }

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await mongoose.connect(MONGODB_URI, options);
      console.log(`[Database] MongoDB connected successfully to database: "${mongoose.connection.name}"`);
      return;
    } catch (error) {
      const msg = String(error?.message || '');
      if (attempt < 3 && (msg.includes('querySrv') || msg.includes('ECONNREFUSED') || msg.includes('ENOTFOUND'))) {
        console.warn(`[Database] Connection attempt ${attempt} failed (${msg}). Retrying with public DNS fallback...`);
        try {
          dns.setServers(['8.8.8.8', '1.1.1.1']);
        } catch {
          // ignore DNS server override errors
        }
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }
      console.error('[Database] MongoDB connection failed:', msg);
      process.exit(1);
    }
  }
};

module.exports = { connectDatabase };

