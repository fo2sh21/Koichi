import http from "node:http";

const PORT = 45831;
const BODY = JSON.stringify({ status: "ok", marker: "HEALTH-YARDSTICK-7q2xd9" });

const server = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(BODY);
  } else {
    res.writeHead(404);
    res.end("nope");
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`listening on ${PORT}`);
});
