import { describe, expect, it } from "vitest";

import {
  deleteContactProfile,
  getContactProfile,
  listContactProfiles,
  upsertContactProfile,
  type UpsertContactProfileInput,
} from "./contact-profiles";
import { getContactProfile as getContactProfileAlias } from "./contacts";
import { createFakeDianDb } from "./fake-db.test-helper";

const PROFILE_INPUT: UpsertContactProfileInput = {
  doc_type: "31",
  doc_number: "900123456",
  dv: "8",
  organization_type: "1",
  tax_level_code: "48",
  tax_responsibilities: ["O-13"],
  municipality_code: "11001",
  municipality_name: "Bogotá",
  department_name: "Cundinamarca",
  address: "Calle 123 # 45-67",
  email: "cliente@example.test",
  phone: "+573000000001",
  country_code: "CO",
};

function contactsFixture() {
  return [
    { id: "contact-1", account_id: "acc-1" },
    { id: "contact-2", account_id: "acc-2" },
  ];
}

describe("dian/contact-profiles — account-scoped CRUD", () => {
  it("creates/reads/updates/lists/deletes fiscal profiles", async () => {
    const fake = createFakeDianDb({ contacts: contactsFixture() });
    await expect(getContactProfile(fake.db, "acc-1", "contact-1")).resolves.toBeNull();

    const created = await upsertContactProfile(
      fake.db,
      "acc-1",
      "contact-1",
      PROFILE_INPUT,
      "user-1",
    );
    expect(created.contact_id).toBe("contact-1");
    expect(created.doc_number).toBe("900123456");
    expect(created.dv).toBe("8");
    expect(created.country_code).toBe("CO");

    const fetched = await getContactProfileAlias(fake.db, "acc-1", "contact-1");
    expect(fetched?.id).toBe(created.id);

    const updated = await upsertContactProfile(fake.db, "acc-1", "contact-1", {
      email: "otro@example.test",
    });
    expect(updated.email).toBe("otro@example.test");
    expect(updated.doc_number).toBe("900123456");

    const list = await listContactProfiles(fake.db, "acc-1");
    expect(list).toHaveLength(1);
    expect(list[0].contact_id).toBe("contact-1");
    expect(await listContactProfiles(fake.db, "acc-2")).toEqual([]);

    expect(await deleteContactProfile(fake.db, "acc-1", "contact-1")).toBe(true);
    expect(await deleteContactProfile(fake.db, "acc-1", "contact-1")).toBe(false);
    await expect(getContactProfile(fake.db, "acc-1", "contact-1")).resolves.toBeNull();
  });

  it("rejects contacts from another account and invalid fiscal data", async () => {
    const fake = createFakeDianDb({ contacts: contactsFixture() });
    await expect(
      upsertContactProfile(fake.db, "acc-1", "contact-2", PROFILE_INPUT),
    ).rejects.toMatchObject({ code: "contact_not_found" });

    await expect(
      upsertContactProfile(fake.db, "acc-1", "contact-1", {
        ...PROFILE_INPUT,
        dv: "0",
      }),
    ).rejects.toMatchObject({ code: "invalid_dv" });

    await expect(
      upsertContactProfile(fake.db, "acc-1", "contact-1", {
        ...PROFILE_INPUT,
        email: "bad",
      }),
    ).rejects.toMatchObject({ code: "invalid_email" });

    await expect(
      upsertContactProfile(fake.db, "acc-1", "contact-1", {
        ...PROFILE_INPUT,
        doc_type: "99",
      }),
    ).rejects.toMatchObject({ code: "invalid_doc_type" });

    await expect(
      upsertContactProfile(fake.db, "acc-1", "contact-1", {
        ...PROFILE_INPUT,
        municipality_code: null,
      }),
    ).rejects.toMatchObject({ code: "contact_profile_incomplete" });
  });

  it("never reads another account profile", async () => {
    const fake = createFakeDianDb({
      contacts: contactsFixture(),
      dian_contact_profiles: [
        {
          id: "p-b",
          account_id: "acc-2",
          contact_id: "contact-2",
          doc_type: "31",
          doc_number: "900123456",
          dv: "8",
          tax_responsibilities: [],
          country_code: "CO",
        },
      ],
    });
    await expect(getContactProfile(fake.db, "acc-1", "contact-2")).resolves.toBeNull();
    await expect(getContactProfile(fake.db, "acc-2", "contact-2")).resolves.not.toBeNull();
  });
});
