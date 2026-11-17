import { startProxy, mkUser, openApp, waitFor, tick, sql } from "./harness.mjs";
const srv = await startProxy();
const cust = mkUser("ลูกค้าจริง", "customer", "U" + "a1".repeat(16));
const { w, logs } = openApp("/home/claude/laundry_v2/liff/customer/index.html", cust);
try {
  await waitFor(() => /จองเครื่อง/.test(w.document.getElementById("app").textContent) && w.S && w.S.prices.length === 12, 6000);
  console.log("customer app loaded from the real stack: shop =", w.S.settings.name, "| prices:", w.S.prices.length, "| machines on board:", w.S.board.length, "| role:", w.S.role);
} catch (e) { console.log("FAILED:", e.message, "\nlogs:", logs.slice(0, 5), "\napp text:", w.document.getElementById("app").textContent.slice(0, 300)); }
w.close(); srv.close(); process.exit(0);
