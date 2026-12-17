import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  assertionHeader,
  signAccessToken,
} from "../../../packages/engine/test/auth-support.ts";
import { twoUsers } from "../../../packages/engine/test/support/two-users.ts";
import {
  planSettingsKey,
  readPlanSettings,
  savePlanSettings,
} from "../src/plan-api.ts";
import {
  accountKey,
  addUser,
  mapClientId,
  readAccount,
  readMappings,
  removeMapping,
  saveDaySettings,
  timezones,
} from "../src/settings-api.ts";
import { test } from "./support.mts";
import "./tsx.mts";

const {
  AccountRow,
  AccountSettings,
  DayBoundaryForm,
  LunchOrderForm,
  lunchOrderChanges,
  lunchOrderFailure,
  lunchOrderSave,
  MappingList,
} = await import("../src/settings.tsx");
const signal = new AbortController().signal;
const render = (
  node: ReactElement,
  data: [readonly unknown[], unknown][] = [],
) => {
  const client = new QueryClient();
  for (const [key, value] of data) client.setQueryData(key, value);
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, node),
  );
};
type Setup = Awaited<ReturnType<typeof twoUsers>>;
const actAs = (context: TestContext, person: Setup["admin"]) =>
  context.mock.method(globalThis, "fetch", person.request);

test("day settings form saves timezone and day start", async (context) => {
  const { admin } = await twoUsers(context, "fallback");
  actAs(context, admin);
  const saved = await saveDaySettings("America/New_York", "6");
  assert.deepEqual(await readAccount(signal), saved);
  assert.deepEqual(saved, {
    ...admin.user,
    timezone: "America/New_York",
    day_start_hour: 6,
  });
  const form = render(
    createElement(DayBoundaryForm, { account: saved, online: true }),
  );
  assert.match(form, /<option value="America\/New_York" selected="">/);
  assert.match(form, /<option value="6" selected="">6:00 AM/);
});

test("mappings list, remove and admin map a Client ID", async (context) => {
  const setup = await twoUsers(context, "access");
  actAs(context, setup.admin);
  const values = {
    client_id: "Invented-Agent",
    user_id: String(setup.member.user.id),
    name: "Agent B",
  };
  const mapping = await mapClientId(values);
  actAs(context, setup.member);
  await assert.rejects(mapClientId({ ...values, client_id: "Other" }), {
    status: 403,
  });
  setup.setNow("2026-01-01T00:00:10.000Z");
  const agent = assertionHeader(
    await signAccessToken({ sub: "", common_name: "Invented-Agent" }),
  );
  assert.equal(
    (await setup.app.request("/api/me", { headers: agent })).status,
    200,
  );
  const listed = await readMappings(signal);
  assert.deepEqual(listed, [
    { ...mapping, last_used_at: "2026-01-01T00:00:10.000Z" },
  ]);
  const html = render(
    createElement(MappingList, {
      person: 2,
      timezone: "UTC",
      mappings: listed,
      online: true,
    }),
  );
  assert.match(
    html,
    /Agent B.*Last used <time dateTime="2026-01-01T00:00:10.000Z">/,
  );
  assert.doesNotMatch(html, /Invented-Agent/);
  await removeMapping(mapping.id);
  assert.deepEqual(await readMappings(signal), []);
  const refused = await setup.app.request("/api/me", { headers: agent });
  assert.equal(refused.status, 403);
  assert.equal((await refused.json()).error.code, "unknown_agent");
});

test("admin adds a user by Access email or by password", async (context) => {
  for (const mode of ["access", "fallback"] as const) {
    const setup = await twoUsers(context, mode);
    actAs(context, setup.member);
    const person = {
      username: `example-${mode}`,
      email: "new@example.com",
      password: "invented-new-password",
    };
    await assert.rejects(addUser(person), { status: 403 });
    actAs(context, setup.admin);
    const added = await addUser(
      mode === "access"
        ? { username: person.username, email: person.email }
        : { username: person.username, password: person.password },
    );
    const signedIn =
      mode === "access"
        ? await setup.app.request("/api/session", {
            headers: assertionHeader(
              await signAccessToken({ email: person.email }),
            ),
          })
        : await setup.signIn(person);
    assert.equal(signedIn.status, 200);
    assert.deepEqual((await signedIn.json()).user, added);
  }
});

test("mapping screens hide in fallback mode and admin forms hide for members", () => {
  const account = {
    id: 2,
    username: "example-member",
    timezone: "UTC",
    day_start_hour: 4,
    is_admin: false,
  };
  const screen = (mode: "access" | "fallback", is_admin: boolean) =>
    render(
      createElement(AccountSettings, {
        session:
          mode === "access"
            ? { mode, user: account, logout_url: "https://example.com/logout" }
            : { mode, user: account },
        online: false,
      }),
      [[accountKey(2), { ...account, is_admin }]],
    );
  const accessAdmin = screen("access", true);
  assert.match(accessAdmin, /Day boundary.*Agents/s);
  assert.match(accessAdmin, /Add an agent/);
  assert.doesNotMatch(accessAdmin, /Person ID|Add a person/);
  const fallbackAdmin = screen("fallback", true);
  assert.match(fallbackAdmin, /Day boundary/);
  assert.doesNotMatch(fallbackAdmin, /Agents|Add an agent|Add a person/);
  assert.doesNotMatch(screen("access", false), /Add a person|Add an agent/);
});

test("timezone choices always include UTC once", () => {
  const choices = timezones("America/New_York");
  assert.ok(choices.includes("UTC"));
  assert.equal(new Set(choices).size, choices.length);
});

test("day start reads as a 12-hour clock", () => {
  const account = {
    id: 3,
    username: "example-sam",
    timezone: "UTC",
    day_start_hour: 0,
    is_admin: false,
  };
  const selected = (day_start_hour: number) =>
    render(
      createElement(DayBoundaryForm, {
        account: { ...account, day_start_hour },
        online: true,
      }),
    ).match(/<option value="\d+" selected="">([^<]+)</)?.[1];
  assert.deepEqual([0, 12, 23].map(selected), [
    "12:00 AM",
    "12:00 PM",
    "11:00 PM",
  ]);
});

test("sign out shows while settings load or offline", () => {
  const user = { id: 3, username: "example-sam" };
  const session = { mode: "fallback" as const, user };
  const slot = createElement(AccountRow, {
    session,
    pending: false,
    onSignOut: () => {},
  });
  const screen = (online: boolean) =>
    render(createElement(AccountSettings, { session, online, signOut: slot }));
  const loading = screen(true);
  assert.match(loading, /aria-busy="true".*Loading settings/s);
  assert.match(loading, /example-sam.*Password sign-in.*Sign out/s);
  const offline = screen(false);
  assert.match(offline, /Settings unavailable offline/);
  assert.match(offline, /Sign out/);
  assert.doesNotMatch(offline, /aria-busy/);
});

test("lunch order cap and tip show, save and survive a reload", async (context) => {
  const { admin } = await twoUsers(context, "fallback");
  actAs(context, admin);
  const form = (settings: { overage_cap_cents: number; tip_percent: number }) =>
    render(
      createElement(LunchOrderForm, { person: 1, settings, online: true }),
    );
  const defaults = await readPlanSettings(signal);
  assert.deepEqual(defaults, { overage_cap_cents: 0, tip_percent: 0 });
  assert.match(form(defaults), /id="settings-cap"[^>]*value="0.00"/);
  const changes = lunchOrderChanges(defaults, "12.5", "18");
  assert.deepEqual(changes, { overage_cap_cents: 1250, tip_percent: 18 });
  await savePlanSettings(changes ?? {});
  const reloaded = await readPlanSettings(signal);
  assert.deepEqual(reloaded, { overage_cap_cents: 1250, tip_percent: 18 });
  const html = form(reloaded);
  assert.match(html, /id="settings-cap"[^>]*value="12.50"/);
  assert.match(html, /id="settings-tip"[^>]*value="18"/);
});

test("lunch order fields refuse empty entries and show the engine's range error", async (context) => {
  const { admin } = await twoUsers(context, "fallback");
  actAs(context, admin);
  const settings = { overage_cap_cents: 0, tip_percent: 0 };
  assert.deepEqual(lunchOrderChanges(settings, "0.00", "0"), {});
  for (const [cap, tip] of [
    ["", "0"],
    ["0.00", ""],
    ["-1", "0"],
    ["1.234", "0"],
    ["0.00", "12.5"],
  ] as const)
    assert.equal(lunchOrderChanges(settings, cap, tip), null, `${cap}|${tip}`);
  const refused = async (changes: object) =>
    lunchOrderFailure(
      await savePlanSettings(changes).then(
        () => assert.fail("saved"),
        (error: unknown) => error,
      ),
    );
  assert.equal(
    await refused(lunchOrderChanges(settings, "10000.01", "0") ?? {}),
    "Cap is out of range",
  );
  assert.equal(
    await refused(lunchOrderChanges(settings, "0.00", "101") ?? {}),
    "Tip is out of range",
  );
  assert.deepEqual(await readPlanSettings(signal), settings);
});

test("an agent's save while the page is open is not sent back", async (context) => {
  const { admin } = await twoUsers(context, "fallback");
  actAs(context, admin);
  await savePlanSettings({ tip_percent: 18 });
  const pageRead = await readPlanSettings(signal);
  await savePlanSettings({ tip_percent: 15 });
  const changes = lunchOrderChanges(pageRead, "5", undefined);
  assert.deepEqual(changes, { overage_cap_cents: 500 });
  await savePlanSettings(changes ?? {});
  assert.deepEqual(await readPlanSettings(signal), {
    overage_cap_cents: 500,
    tip_percent: 15,
  });
});

test("a tip-only change sends only the tip", () => {
  const settings = { overage_cap_cents: 1250, tip_percent: 0 };
  assert.deepEqual(lunchOrderChanges(settings, "12.5", "18"), {
    tip_percent: 18,
  });
});

test("the form's own save keeps Save and the fields disabled until it lands", async (context) => {
  const { admin } = await twoUsers(context, "fallback");
  actAs(context, admin);
  const person = admin.user.id;
  const client = new QueryClient();
  let cleared = false;
  const save = lunchOrderSave(client, person, () => {
    cleared = true;
  });
  const landed = client
    .getMutationCache()
    .build(client, save)
    .execute({ tip_percent: 18 });
  const form = () =>
    renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(LunchOrderForm, {
          person,
          settings: { overage_cap_cents: 0, tip_percent: 0 },
          online: true,
        }),
      ),
    );
  const pending = form();
  assert.match(pending, /<button[^>]*disabled=""[^>]*>Saving\.\.\.<\/button>/);
  assert.match(pending, /id="settings-cap"[^>]*disabled=""/);
  assert.match(pending, /id="settings-tip"[^>]*disabled=""/);
  await landed;
  assert.deepEqual(client.getQueryData(planSettingsKey(person)), {
    overage_cap_cents: 0,
    tip_percent: 18,
  });
  assert.ok(cleared);
  const afterSave = form();
  assert.doesNotMatch(afterSave, /id="settings-(cap|tip)"[^>]*disabled=""/);
  assert.doesNotMatch(afterSave, /Saving\.\.\./);
  assert.match(afterSave, /<button[^>]*disabled=""[^>]*>Save<\/button>/);
});

test("a failed refetch keeps the form when settings are cached", () => {
  const account = {
    id: 3,
    username: "example-sam",
    timezone: "UTC",
    day_start_hour: 4,
    is_admin: false,
  };
  const client = new QueryClient();
  client.setQueryData(accountKey(3), account);
  client.setQueryData(planSettingsKey(3), {
    overage_cap_cents: 0,
    tip_percent: 0,
  });
  client
    .getQueryCache()
    .find({ queryKey: planSettingsKey(3) })
    ?.setState({ status: "error", error: new Error("offline") });
  const html = renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(AccountSettings, {
        session: { mode: "fallback", user: account },
        online: false,
      }),
    ),
  );
  assert.match(html, /aria-label="Lunch orders"/);
  assert.doesNotMatch(html, /Couldn’t load lunch orders/);
});
