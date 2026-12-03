import { describe, it, expect } from "vitest";
import { mainOfficePeople, peopleFor, resolveUser, suggestUser } from "@/lib/integrations/etimeoffice-parse";

describe("the second office's punch machine", () => {
  const people = [
    { id: "main", name: "Main Person", employeeCode: "4" },
    { id: "mehak", name: "Mehak Parikh", employeeCode: null },
  ];
  it("never matches its codes by Employee Code, which belongs to the main office's numbering", () => {
    expect(resolveUser("00004", {}, peopleFor("etimeoffice", people))).toBe("main");
    expect(resolveUser("00004", {}, peopleFor("etimeoffice_2", people))).toBeNull();
  });
  it("takes its people away from the main office's machine, however they would have matched there", () => {
    const main = mainOfficePeople(people, { "5": "main", "9": "" });
    expect(resolveUser("00004", {}, main)).toBeNull();
    expect(resolveUser("1", { "1": "main" }, main)).toBeNull();
    expect(mainOfficePeople(people, undefined)).toEqual(people);
  });
  it("tracks the people chosen on its card, and suggests by name", () => {
    const theirs = peopleFor("etimeoffice_2", people);
    expect(resolveUser("00004", { "4": "mehak" }, theirs)).toBe("mehak");
    expect(suggestUser("MEHAK PARIKH", theirs)).toBe("mehak");
    expect(resolveUser("00009", { "4": "mehak" }, theirs)).toBeNull();
  });
});
