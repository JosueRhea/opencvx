// Backups of a deployment that belongs to a project: made, downloaded, restored here and elsewhere, and by a schedule.
//   node control-tests/backups.mjs
import { app, ask, command, convex, member, ok, on, run, sql, until } from "./rig.mjs";

await run(async () => {
  // The notes of production are backed up, spoiled and restored; then the same backup fills the dev deployment.
  const ada = member("ada@example.com");
  const shop = app("shop");
  await convex(shop, ["dev", "--once", "--configure", "new", "--project", "Shop", "--dev-deployment", "cloud", "--team", "ada"], { token: ada });
  const pushed = await convex(shop, ["deploy", "-y"], { token: ada });
  ok("there is an app", pushed.code === 0, pushed.text);
  const open = (deploymentType) => ask(ada, "POST", "/api/deployment/provision_and_authorize", { teamSlug: "ada", projectSlug: "shop", deploymentType });
  const [{ deploymentName: prod, adminKey: prodKey }, { deploymentName: dev, adminKey: devKey }] = (await Promise.all([open("prod"), open("dev")])).map((x) => x.json);
  const [onProd, onDev] = [on(prod, prodKey), on(dev, devKey)];
  const udf = (where, kind, name, args = {}) => where("POST", `/api/${kind}`, { path: name, args, format: "json" });
  const notes = async (where) => (await udf(where, "query", "hello:who")).json?.value?.match(/(\d+) notes/)?.[1];
  const backups = "/api/v1/backups";
  const complete = async (where, id) => (await until(() => where("GET", `${backups}/${id}`), (x) => x.json?.state === "complete")).json;
  await udf(onProd, "mutation", "hello:add"); await udf(onProd, "mutation", "hello:add");
  const asked = await onProd("POST", `${backups}/request`, { includeStorage: true });
  ok("a backup is asked for", asked.json?.state === "requested" && asked.json.sourceDeploymentName === prod && asked.json.includeStorage === true, asked);
  const made = await complete(onProd, asked.json.id);
  ok("it is made, and kept for a week", made?.sizeBytes > 0 && Math.round((made.expirationTime - made.requestedTime) / 864e5) === 7, made);
  const zip = await onProd("GET", `${backups}/${made.id}/download`);
  ok("it can be downloaded", zip.status === 200 && zip.bytes.length === made.sizeBytes && zip.bytes.subarray(0, 2).toString() === "PK", zip);
  const seen = await udf(onProd, "query", "_system/frontend/latestExport:listCloudBackups", { paginationOpts: { numItems: 5, cursor: null } });
  ok("the dashboard sees it", seen.json?.value?.page?.[0]?._id === made.id && seen.json.value.page[0].state === "completed", seen);
  const manual = await udf(onProd, "query", "_system/frontend/latestExport:default");
  ok("and does not take it for an export", manual.json?.status === "success" && manual.json.value === null, manual);

  const restore = async (where, body) => {
    const x = await where("POST", `${backups}/restore`, body);
    if (x.status !== 200) return x;
    const one = `/api/v1/imports/${x.json.importId}`;
    const ready = await until(() => where("GET", one), (y) => ["awaiting_confirmation", "failed"].includes(y.json?.state));
    if (ready.json.state === "failed") return ready;
    await where("POST", `${one}/confirm`);
    return until(() => where("GET", one), (y) => ["completed", "failed"].includes(y.json?.state));
  };
  await udf(onProd, "mutation", "hello:add");
  ok("something is written after the backup", (await notes(onProd)) === "3");
  let back = await restore(onProd, { backupId: made.id });
  ok("the restore brings back what was", back.json?.state === "completed" && (await notes(onProd)) === "2", back);
  back = await restore(onDev, { backupId: made.id, sourceDeploymentName: prod });
  ok("another deployment is filled with it", back.json?.state === "completed" && (await notes(onDev)) === "2", back);
  ok("the backup is still there", (await onProd("GET", `${backups}/${made.id}`)).json?.state === "complete");
  const narrow = (await ask(ada, "POST", `/v1/deployments/${dev}/create_deploy_key`, { name: "narrow" })).json?.deployKey?.replace(/^[a-z]+:/, "");
  back = await restore(on(dev, narrow), { backupId: made.id, sourceDeploymentName: prod });
  ok("a key for one deployment does not reach another's backups", back.status === 404 && back.json.code === "DeploymentNotFound", back);
  const master = command("deployment", "rotate-key", dev);
  // The threads of the node learn of the new secret one after the other.
  back = await until(() => restore(on(dev, master), { backupId: made.id, sourceDeploymentName: prod }), (x) => x.status !== 401);
  ok("nor does the operator's key of one", back.json?.code === "CrossDeploymentRestoreUnavailable", back);

  // Pages, and deleting.
  const second = (await onProd("POST", `${backups}/request`, { includeStorage: false })).json;
  ok("one without files", second?.includeStorage === false, second);
  await complete(onProd, second.id);
  const one = (await onProd("GET", `${backups}?limit=1`)).json;
  const two = (await onProd("GET", `${backups}?cursor=${encodeURIComponent(one?.pagination.nextCursor)}`)).json;
  ok("they are listed in pages, the newest first", one?.pagination.hasMore && one.backups[0].id === second.id && two?.pagination.hasMore === false && two.backups.length === 1 && two.backups[0].id === made.id, { one, two });
  ok("a wrong cursor is refused", (await onProd("GET", `${backups}?cursor=zz`)).json?.code === "InvalidCursor");
  ok("one is deleted", (await onProd("DELETE", `${backups}/${second.id}`)).status === 200 && (await onProd("GET", `${backups}/${second.id}`)).status === 404 && (await onProd("GET", `${backups}/${second.id}/download`)).json?.code === "ExportExpired");
  back = await restore(onProd, { backupId: second.id });
  ok("and cannot be restored", back.json?.code === "BackupExpired", back);

  // A schedule.
  ok("there is no schedule at first", (await onProd("GET", `${backups}/schedule`)).json === null);
  const plan = await onProd("PUT", `${backups}/schedule`, { frequency: "weekly", dayOfWeek: "monday", hourUtc: 3, minuteUtc: 5, expirationDeltaSecs: 1209600 });
  const when = new Date(plan.json?.nextRun);
  ok("backups every Monday", plan.json?.dayOfWeek === "monday" && plan.json.cronspec === "5 3 * * 1" && when.getUTCDay() === 1 && when.getUTCHours() === 3 && when.getUTCMinutes() === 5 && when > Date.now(), plan);
  ok("the schedule is remembered", JSON.stringify((await onProd("GET", `${backups}/schedule`)).json) === JSON.stringify(plan.json));
  await sql("UPDATE backup_plans SET next = 1");
  const auto = (await until(() => onProd("GET", backups), (x) => x.json?.backups.length === 2 && x.json.backups[0].state === "complete")).json?.backups;
  ok("a backup is made when it is due, and kept as long as the schedule says", auto?.length === 2 && Math.round((auto[0].expirationTime - auto[0].requestedTime) / 864e5) === 14, auto);
  ok("the next one is due as planned", (await onProd("GET", `${backups}/schedule`)).json?.nextRun === plan.json?.nextRun);
  ok("the schedule is ended", (await onProd("DELETE", `${backups}/schedule`)).status === 200 && (await onProd("GET", `${backups}/schedule`)).json === null);
  const outside = command("deployment", "create", "outside");
  ok("a deployment without a project has no backups", (await on("outside", outside)("POST", `${backups}/request`)).json?.code === "BackupEntitlementUnavailable");
  const refused = (...args) => { try { command("deployment", "place", ...args); return false; } catch { return true; } };
  ok("it is not placed where nobody could find it", refused("outside", "nobody/x", "prod") && refused("outside", "ada/shop", "prod") && refused("outside", "ada/Shop", "dev") && refused("outside", "ada/shop", "preview") && refused("none", "ada/old", "prod"));
  command("deployment", "place", "outside", "ada/old", "prod");
  ok("once it is in one it has them, and keeps its key", (await on("outside", outside)("POST", `${backups}/request`)).json?.state === "requested" && refused("outside", "ada/old", "dev"));
  ok("and its team sees it", (await ask(ada, "GET", "/v1/teams/ada/projects/old")).json?.prodDeploymentName === "outside");
});
