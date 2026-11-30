import { describe, it, expect } from "vitest";
import { catchUpFrom, codeKey, etimeAuthHeader, parseInOut, resolveUser, suggestUser } from "@/lib/integrations/etimeoffice-parse";

const record = (over: Record<string, string>) => ({
  Empcode: "0001", Name: "TEST ONE", DateString: "30/11/2026", INTime: "--:--", OUTTime: "--:--", WorkTime: "00:00", Status: "A", ...over,
});

describe("eTimeOffice in/out answers", () => {
  it("reads Indian wall-clock times", () => {
    const [d] = parseInOut({ InOutPunchData: [record({ INTime: "09:01", OUTTime: "10:38", WorkTime: "01:37", Status: "P" })] });
    expect(d.day).toBe("2026-11-30");
    expect(d.inAt).toBe("2026-11-30T03:31:00.000Z");
    expect(d.outAt).toBe("2026-11-30T05:08:00.000Z");
    expect(d.workMinutes).toBe(97);
  });
  it("keeps the breaks out of the worked time", () => {
    const [d] = parseInOut({ InOutPunchData: [record({ INTime: "07:12", OUTTime: "10:45", WorkTime: "01:46" })] });
    expect(d.workMinutes).toBe(106);
  });
  it("leaves the out time empty until there is one, and has no times for an absent person", () => {
    const [present, absent] = parseInOut({ InOutPunchData: [record({ INTime: "10:28" }), record({ Empcode: "0002" })] });
    expect([present.outAt, present.workMinutes]).toEqual([null, null]);
    expect(absent.inAt).toBeNull();
  });
  it("puts an early-morning out time on the next day and ignores a repeated single punch", () => {
    const [night, single] = parseInOut({ InOutPunchData: [record({ INTime: "22:00", OUTTime: "06:00" }), record({ INTime: "09:00", OUTTime: "09:00" })] });
    expect(night.outAt).toBe("2026-12-01T00:30:00.000Z");
    expect(single.outAt).toBeNull();
  });
  it("skips anything it cannot read", () => {
    expect(parseInOut({ InOutPunchData: [record({ DateString: "bad" }), record({ Empcode: "" })] })).toEqual([]);
    expect(parseInOut(null)).toEqual([]);
  });
  it("signs in with the four-part Basic header", () => {
    const header = etimeAuthHeader({ corporateId: "FIRM", username: "user", password: "p:w" });
    expect(Buffer.from(header.replace("Basic ", ""), "base64").toString()).toBe("FIRM:user:p:w:True");
  });
});

describe("which days an ordinary fetch asks for", () => {
  it("is yesterday and today while it runs every day, including across a month end", () => {
    expect(catchUpFrom("2026-12-01", "2026-12-01", 31)).toBe("2026-11-30");
    expect(catchUpFrom("2026-12-01", undefined, 31)).toBe("2026-11-30");
  });
  it("reaches back after an outage, but not beyond the limit", () => {
    expect(catchUpFrom("2026-12-10", "2026-12-05", 31)).toBe("2026-12-04");
    expect(catchUpFrom("2027-03-01", "2026-12-05", 31)).toBe("2027-01-30");
  });
});

describe("matching employees", () => {
  const people = [
    { id: "a", name: "Asha Rao", employeeCode: "7" },
    { id: "b", name: "Vikram Shah", employeeCode: null },
    { id: "c", name: "Vikram Iyer", employeeCode: null },
  ];
  it("treats leading zeros as the same code", () => {
    expect(codeKey("0007")).toBe("7");
    expect(resolveUser("0007", {}, people)).toBe("a");
  });
  it("lets the saved choice win, including ignoring a code", () => {
    expect(resolveUser("0007", { "7": "b" }, people)).toBe("b");
    expect(resolveUser("0007", { "7": "" }, people)).toBeNull();
    expect(resolveUser("0099", { "99": "someone-who-left" }, people)).toBeNull();
  });
  it("suggests by name only when exactly one person fits", () => {
    expect(suggestUser("ASHA", people)).toBe("a");
    expect(suggestUser("Vikram Shah", people)).toBe("b");
    expect(suggestUser("VIKRAM", people)).toBeNull();
    expect(suggestUser("", people)).toBeNull();
  });
});
