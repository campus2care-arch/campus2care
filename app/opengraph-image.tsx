import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { ImageResponse } from "next/og";

export const alt = "Campus2Care. Helping students show up ready for hospital service.";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

export default async function OpenGraphImage() {
  const logo = await readFile(join(process.cwd(), "public/images/C2C-logo.png"), "base64");

  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "0 80px",
          color: "#f7f7f4",
          backgroundColor: "#151515",
          backgroundImage: "radial-gradient(circle at 85% 30%, #b3131b 0%, rgba(179,19,27,0.35) 45%, rgba(21,21,21,0) 72%)",
        }}
      >
        <div style={{ display: "flex", flexDirection: "column", width: 660 }}>
          <div style={{ display: "flex", fontSize: 40, fontWeight: 700 }}>Campus2Care</div>
          <div style={{ display: "flex", marginTop: 24, fontSize: 76, lineHeight: 1.02, letterSpacing: "-0.04em" }}>
            Helping students show up ready for hospital service.
          </div>
          <div style={{ display: "flex", marginTop: 36, fontSize: 30 }}>
            Student-led 501(c)(3) nonprofit · Boston
          </div>
        </div>
        <img alt="" src={`data:image/png;base64,${logo}`} width={320} height={320} style={{ borderRadius: 160 }} />
      </div>
    ),
    size,
  );
}
