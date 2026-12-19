require("dotenv").config();
const http = require("http");
const mongoose = require("mongoose");
const app = require("./src/app");
const realtime = require("./src/services/realtime");

const PORT = process.env.PORT || 3000;

for (const k of ["MONGO_URI", "JWT_SECRET", "CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET"]) {  if (!process.env[k]) {
    console.error(`Missing ${k} in .env`);
    process.exit(1);
  }
}

// Express and Socket.IO share ONE http server, so they use the same port.
const server = http.createServer(app);
realtime.init(server);

mongoose.connect(process.env.MONGO_URI)
  .then(async () => {
    console.log("MongoDB Connected Successfully!");
    await mongoose.syncIndexes(); // Atlas me indexes bana deta hai
    server.listen(PORT, () => {
      console.log(`SENTRA Backend running on http://localhost:${PORT} (REST + live alerts)`);
      realtime.startEscalation(); // warns the admins when a staff member does not accept a task in time
    });
  })
  .catch((error) => {
    console.error("MongoDB Connection Failed:", error.message);
    process.exit(1);
  });