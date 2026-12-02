import { describe, it, expect } from "vitest";
import { cleanBaseUrl, driveRedirectUri, driveStatusView, monthFolderPath } from "@/lib/integrations/google-drive";
import { effectiveStatus } from "@/lib/integrations/drive-transfer";
import { MAX_DRIVE_UPLOAD_BYTES, allowedForDrive, assetTypeOf, driveLinks } from "@/lib/integrations/drive-limits";

describe("google drive hand-off", () => {
  it("files videos into year and month folders", () => {
    expect(monthFolderPath("2026-11-03")).toEqual(["Equitywala Content", "2026", "11 - November"]);
    expect(monthFolderPath("2027-01-31")).toEqual(["Equitywala Content", "2027", "01 - January"]);
  });
  it("never exposes the secret or refresh token in the status view", () => {
    const v = driveStatusView({ clientId: "123456789012-abcdefghijklmnop.apps.googleusercontent.com", clientSecret: "GOCSPX-secret", refreshToken: "1//rt", email: "a@b.com" });
    expect(JSON.stringify(v)).not.toContain("GOCSPX");
    expect(JSON.stringify(v)).not.toContain("1//rt");
    expect(v).toMatchObject({ hasCredentials: true, hasSecret: true, connected: true, email: "a@b.com" });
    expect(v.clientId).toContain("apps.googleusercontent.com");
    expect(driveStatusView(null)).toMatchObject({ hasCredentials: false, connected: false });
  });
  it("treats a copy stuck 'uploading' for a long time as failed, so it can be retried", () => {
    const old = new Date(Date.now() - 60 * 60_000);
    expect(effectiveStatus({ status: "uploading", updatedAt: old })).toBe("failed");
    expect(effectiveStatus({ status: "uploading", updatedAt: new Date() })).toBe("uploading");
    expect(effectiveStatus({ status: "done", updatedAt: old })).toBe("done");
  });
  it("builds the redirect address from the typed public address, not the server's internal localhost", () => {
    const path = "/api/settings/integrations/google-drive/oauth/callback";
    expect(driveRedirectUri("https://localhost:3000", { redirectBase: "https://crm.equitywala.com/x/" })).toBe("https://crm.equitywala.com" + path);
    expect(driveRedirectUri("https://crm.equitywala.com", null)).toBe("https://crm.equitywala.com" + path);
    expect(cleanBaseUrl("crm.equitywala.com")).toBeNull();
    expect(cleanBaseUrl("https://crm.equitywala.com/dashboard")).toBe("https://crm.equitywala.com");
  });
  it("takes any content file for the library but only videos for the tracker", () => {
    expect(allowedForDrive("image/png", "poster.png", "any")).toBe(true);
    expect(allowedForDrive("application/octet-stream", "deck.PPTX", "any")).toBe(true);
    expect(allowedForDrive("application/zip", "pack.zip", "any")).toBe(true);
    expect(allowedForDrive("image/png", "poster.png", "video")).toBe(false);
    expect(allowedForDrive("video/mp4", "clip.mp4", "video")).toBe(true);
    expect(assetTypeOf("image/jpeg", "a.jpg")).toBe("image");
    expect(assetTypeOf("application/octet-stream", "a.pptx")).toBe("presentation");
  });
  it("keeps direct links for a shared image and the Drive page for anything private or a video", () => {
    const base = { fileId: "abc123", webViewLink: "https://drive.google.com/file/d/abc123/view", fileName: "x" };
    expect(driveLinks({ ...base, contentType: "image/png", shared: true })).toEqual({
      fileUrl: "https://drive.google.com/uc?export=view&id=abc123",
      thumbnailUrl: "https://drive.google.com/thumbnail?id=abc123&sz=w1000",
    });
    expect(driveLinks({ ...base, contentType: "application/pdf", fileName: "a.pdf", shared: true }).fileUrl).toContain("export=download");
    expect(driveLinks({ ...base, contentType: "image/png", shared: false })).toEqual({ fileUrl: base.webViewLink });
    expect(driveLinks({ ...base, contentType: "video/mp4", shared: true })).toEqual({ fileUrl: base.webViewLink });
  });
  it("limits only the fallback that stages a file in the CRM's storage, to what one storage upload allows", () => {
    expect(MAX_DRIVE_UPLOAD_BYTES).toBe(5 * 1024 * 1024 * 1024);
  });
});
