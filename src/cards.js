// Builds the "hidden waste" cards for the Hidden Waste and Appliances tabs.
// Everything here is computed from the household's own bills, weather and appliance list, plus an optional
// household profile, so each card carries (1) the usage PATTERN, (2) the CONTEXT that explains it, and
// (3) personalized RECOMMENDATIONS with the household's own dollar figures. No AI is needed to produce them,
// so the numbers are reproducible; Gemini sits on top and summarizes/answers questions about them.

const round = (v, d = 0) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);
const usd = v => `$${Math.round(v).toLocaleString("en-US")}`;
const num = (v, d = 0) => Number(v).toLocaleString("en-US", { maximumFractionDigits: d, minimumFractionDigits: d });
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const SEV_ORDER = { high: 0, medium: 1, low: 2, good: 3 };

// ----- household profile (all optional, whitelisted) -----
const PROFILE_OPTIONS = {
  cooling: ["central", "heatpump", "window", "none"],
  heating: ["electric", "heatpump", "gas", "none"],
  home_day: ["yes", "no"],
  ev: ["yes", "no"],
  people: ["1", "2", "3-4", "5+"]
};
function cleanProfile(p) {
  const out = {};
  for (const [k, allowed] of Object.entries(PROFILE_OPTIONS)) if (p && allowed.includes(String(p[k]))) out[k] = String(p[k]);
  return out;
}

function card(o) {
  return { severity: "medium", confidence: "Moderate", impact_usd: null, impact_note: "", recommendations: [], ...o };
}
const rec = (action, why, saves = null, usd = null, key = null, label = null) => ({ action, why, saves, usd, key, label });
const rangeOf = est => (est && !est.error && est.cost_per_year_range_usd ? est.cost_per_year_range_usd : null);
const fmtDate = iso => { const [y, m, d] = String(iso).split('-').map(Number); return `${MONTHS[m - 1]} ${d}, ${y}`; };

function climateOf(row) {
  const days = row.billing_days || 30;
  if (Number.isFinite(row.cdd) && Number.isFinite(row.hdd)) return row.cdd / days >= row.hdd / days ? "cooling" : "heating";
  const m = Number(String(row.period_start).slice(5, 7));
  return m >= 5 && m <= 9 ? "cooling" : "heating";
}

function saveRange(est) {
  if (!est || est.error || !est.cost_per_year_range_usd) return null;
  const [lo, hi] = est.cost_per_year_range_usd;
  return `${usd(lo)}–${usd(hi)} per year`;
}

// ---------------------------------------------------------------------------------------------
function buildWasteCards({ analysis, appliances, toolbox, profile: rawProfile }) {
  const profile = cleanProfile(rawProfile);
  const rows = analysis.chart_data;
  const w = analysis.waste_summary;
  const eu = analysis.expected_use?.end_use;
  const coef = analysis.expected_use?.coefficients;
  const rate = w.typical_rate_per_kwh || analysis.summary.average_cost_per_kwh || 0;
  const years = Math.max(0.25, rows.reduce((s, r) => s + r.billing_days, 0) / 365);
  const yearKwh = analysis.summary.total_kwh / years;
  const cards = [];
  const hasWeather = analysis.expected_use?.model === "weather";

  const cool3 = toolbox.execute({ name: "estimate_savings", args: { action: "raise_cooling_setpoint_f", amount: 3 } });
  const heat3 = toolbox.execute({ name: "estimate_savings", args: { action: "lower_heating_setpoint_f", amount: 3 } });

  // 1. Unusual-use bills --------------------------------------------------------------------
  const useFlags = w.flagged_periods.filter(f => f.kind === "use" || f.kind === "both").sort((a, b) => b.excess_cost - a.excess_cost).slice(0, 3);
  for (const f of useFlags) {
    const row = rows.find(r => r.period_start === f.period_start);
    if (!row) continue;
    const climate = climateOf(row);
    const recs = [];
    if (climate === "cooling") {
      recs.push(rec("Clean or replace the AC filter and clear leaves or debris from the outdoor unit", "A restricted system runs longer to reach the same temperature, which looks exactly like this kind of extra use."));
      if (profile.cooling !== "none") recs.push(rec("Raise the cooling setpoint 3°F (for example 74°F to 77°F)", "Every degree the AC does not have to remove comes straight off summer use.", saveRange(cool3), rangeOf(cool3), "cool3", "Raise the AC setpoint 3°F"));
      if (profile.home_day === "no") recs.push(rec("Set the thermostat to 80–82°F on weekdays while everyone is out", "Nobody is home to feel it, so cooling an empty house is the easiest waste to cut."));
      if (profile.cooling === "window") recs.push(rec("Cool only the rooms you are using and close their doors", "Window units cool one room well; running several at once multiplies the draw."));
      if (profile.ev === "yes") recs.push(rec("Check whether EV charging was heavier in this period and schedule it overnight", "A charger adds as much as an extra appliance running every day."));
    } else {
      if (profile.heating === "electric" || profile.heating === "heatpump" || !profile.heating) {
        recs.push(rec("Lower the heating setpoint 3°F (for example 70°F to 67°F)", "Heating demand scales with how far indoor temperature sits above outdoor temperature.", saveRange(heat3), rangeOf(heat3), "heat3", "Lower the heating setpoint 3°F"));
      }
      if (profile.heating === "heatpump") recs.push(rec("Keep the thermostat steady instead of big jumps", "Large setpoint swings trigger backup electric heat, which costs two to three times more per unit of heat."));
      if (profile.heating === "electric") recs.push(rec("Use space heaters only in the room you are in, and avoid running them with the central heat", "Resistance heat turns every kWh into exactly one kWh of warmth; there is no efficiency gain."));
      if (profile.heating === "gas") recs.push(rec("Look at the water heater, dryer and plug-in heaters instead", "Gas heating adds little electricity, so extra winter use usually comes from electric appliances or space heaters."));
    }
    recs.push(rec("Think about what changed in these weeks: guests, a new device, a pool pump, a second fridge or freezer, a dehumidifier", "A one-off bump with a normal thermostat usually points to something plugged in, not the weather."));
    cards.push(card({
      id: `use-${f.period_start}`, icon: climate === "cooling" ? "🌡️" : "🔥", tag: "Unusual bill", severity: f.excess_cost >= 40 ? "high" : "medium",
      title: `${f.period_start}: about ${usd(f.excess_cost)} more than the weather explains`,
      impact_usd: f.excess_cost, impact_note: "extra on this bill",
      pattern: `${f.actual_kwh.toLocaleString()} kWh used vs about ${f.expected_kwh ? f.expected_kwh.toLocaleString() : "—"} expected${f.percent_above !== null ? ` (${f.percent_above > 0 ? "+" : ""}${num(f.percent_above, 0)}%)` : ""}: ${num(f.excess_kwh)} extra kWh.`,
      context: Number.isFinite(row.avg_temp_f)
        ? `The average temperature was ${num(row.avg_temp_f, 0)}°F, and ${hasWeather ? "the model already counts that weather, so this is extra use beyond what heat or cold explains." : "the weather is not matched yet; add your city on the Overview tab for a fairer comparison."}`
        : "No weather is matched yet; add your city on the Overview tab so heat and cold are not blamed on you.",
      recommendations: recs.slice(0, 5), confidence: hasWeather ? "High" : "Moderate",
      ask: `Why was my ${f.period_start} bill unusually high and what should I change?`
    }));
  }

  // 2. Price spikes (kWh normal, dollars not) ---------------------------------------------------
  const priceFlags = w.flagged_periods.filter(f => f.kind === "price").sort((a, b) => b.excess_cost - a.excess_cost).slice(0, 2);
  for (const f of priceFlags) {
    cards.push(card({
      id: `price-${f.period_start}`, icon: "💸", tag: "Price spike", severity: f.excess_cost >= 40 ? "high" : "medium",
      title: `${f.period_start}: paid ${usd(f.actual_cost)} for normal use (${usd(f.typical_cost ?? 0)} typical)`,
      impact_usd: f.excess_cost, impact_note: "extra on this bill",
      pattern: `Electricity use was normal (${f.actual_kwh.toLocaleString()} kWh), but you paid $${num(f.price_per_kwh, 3)} per kWh against your usual $${num(rate, 3)}.`,
      context: "Your usage does not explain this money, so lowering use will not fix it. A price jump like this comes from the rate or the bill lines, not from how you used power.",
      recommendations: [
        rec("Put this bill next to a normal month and compare line by line: energy charge per kWh, fuel or energy-cost adjustment, delivery fees, late fee, deposit, taxes", "The extra money is hiding in one of those lines.", `up to ${usd(f.excess_cost)} on this bill`, { once: f.excess_cost }, `price-${f.period_start}`, `Check the ${fmtDate(f.period_start)} bill for a billing error`),
        rec("If the dollar amount or kWh in your CSV was typed wrong, correct it and re-run", "A typo makes a normal bill look like a $100 spike."),
        rec("Check whether your plan has time-of-use or tiered rates, and if so run the dryer, dishwasher and EV charger outside peak hours", "That is the one usage change that lowers a price-driven bill.")
      ],
      confidence: "High", ask: `Why did my ${f.period_start} bill cost so much for normal usage?`
    }));
  }

  // 3. Always-on load ----------------------------------------------------------------------
  if (eu && eu.per_year_kwh.baseload > 0) {
    const base = eu.per_year_kwh.baseload, cost = base * rate;
    const share = (base / (base + eu.per_year_kwh.cooling + eu.per_year_kwh.heating)) * 100;
    const listed = appliances ? appliances.summary.tracked_annual_kwh : null;
    const aboveTypical = appliances ? appliances.appliances.filter(a => a.status === "above" && /refrig|fridge|freezer|dehumid|router|modem/i.test(a.appliance)).map(a => a.appliance) : [];
    const people = profile.people ? ` For a household of ${profile.people} some of this is normal, so judge it by how it changes after you act, not by a fixed target.` : "";
    const recs = [
      rec("Put the TV, console, computer and speakers on one switchable power strip and turn it off at night", "Devices on standby draw power 24 hours a day; this is the cheapest always-on cut.", `${usd(cost * 0.05)}–${usd(cost * 0.1)} per year (5–10% of always-on load)`, [cost * 0.05, cost * 0.1], "always_on", "Switch off standby electronics at night"),
    ];
    if (aboveTypical.length) recs.push(rec(`Re-check ${aboveTypical.slice(0, 2).join(" and ")}: the listed rating is above the typical range`, "Running all day, an overrated or old unit adds more than any gadget on standby.", null));
    else recs.push(rec("Check for a second fridge, freezer or old dehumidifier running in a garage or basement", "A forgotten unit can cost $60–$150 per year by itself.", null));
    if (profile.home_day === "no") recs.push(rec("Set computers, printers and game consoles to sleep or fully off when you leave", "Nobody uses them during the day, but they still draw power."));
    if (!appliances) recs.push(rec("Add your appliance list on the Appliances tab", "It shows which listed items make up this always-on load and which part is still unexplained."));
    cards.push(card({
      id: "always-on", icon: "🔌", tag: "Always-on", severity: share >= 45 ? "medium" : "low",
      title: `Always-on electricity costs about ${usd(cost)} a year`,
      impact_usd: cost, impact_note: "per year, runs every day",
      pattern: `About ${num(base / 365, 1)} kWh every day, in any weather: ${num(share, 0)}% of your yearly electricity.`,
      context: (listed !== null ? `Your appliance list accounts for ${num(listed)} kWh a year of the always-on ${num(base)} kWh, leaving about ${num(Math.max(0, base - listed))} kWh unlisted: standby electronics, lighting, networking and small devices.` : "This is the load that stays even on mild days, so it is a fridge, standby devices, lights and similar items.") + people,
      recommendations: recs.slice(0, 4), confidence: "Moderate", ask: "What is causing my always-on electricity and how do I cut it?"
    }));
  }

  // 4. Cooling / heating drivers --------------------------------------------------------------
  const sums = k => rows.reduce((s, r) => s + (r[k] || 0), 0);
  function monthsOf(key) {
    const byMonth = new Array(12).fill(0);
    rows.forEach(r => { byMonth[Number(r.period_start.slice(5, 7)) - 1] += (r[key] || 0); });
    const total = byMonth.reduce((a, b) => a + b, 0);
    if (!total) return null;
    return byMonth.map((v, i) => [i, v]).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([i]) => MONTHS[i]).sort((a, b) => MONTHS.indexOf(a) - MONTHS.indexOf(b)).join(", ");
  }
  if (eu && eu.per_year_kwh.cooling * rate >= 50 && coef) {
    const cost = eu.per_year_kwh.cooling * rate, c = coef.cooling_kwh_per_day_per_cdd;
    const recs = [];
    if (profile.cooling !== "none") recs.push(rec("Raise the setpoint 3°F, for example 74°F to 77°F", "Cooling load drops with every degree you let the house drift.", saveRange(cool3), rangeOf(cool3), "cool3", "Raise the AC setpoint 3°F"));
    if (profile.home_day === "no") recs.push(rec("Use a schedule: 80–82°F while out, back to your setpoint 30 minutes before you arrive", "You stop paying to cool an empty house."));
    if (profile.cooling === "window") recs.push(rec("Run window units in occupied rooms only, on eco or auto fan", "Cooling the whole house with window units is the most expensive way to do it."));
    recs.push(rec("Close blinds on sun-facing windows from late morning and run ceiling fans in occupied rooms", "Sun through glass is heat the AC has to remove; fans make 3–4°F warmer feel the same."));
    recs.push(rec("Replace the filter every 1–3 months in summer", "A clogged filter makes the system run longer for the same cooling."));
    cards.push(card({
      id: "cooling", icon: "❄️", tag: "Cooling", severity: cost >= 300 ? "medium" : "low",
      title: `Cooling adds about ${usd(cost)} a year`,
      impact_usd: cost, impact_note: "per year, weather-driven",
      pattern: `Cooling is ${num(eu.cooling_percent, 0)}% of your electricity and peaks around ${monthsOf("cdd") || "summer"}.`,
      context: `Each degree-day above 65°F adds about ${num(c, 2)} kWh. On a 90°F day that is roughly ${num(c * 25, 0)} kWh, or ${usd(c * 25 * rate)}, for that one day.`,
      recommendations: recs.slice(0, 4), confidence: hasWeather ? "High" : "Moderate", ask: "How can I cut my cooling cost without being uncomfortable?"
    }));
  }
  if (eu && eu.per_year_kwh.heating * rate >= 50 && coef) {
    const cost = eu.per_year_kwh.heating * rate, h = coef.heating_kwh_per_day_per_hdd;
    const recs = [];
    if (profile.heating !== "gas" && profile.heating !== "none") recs.push(rec("Lower the heating setpoint 3°F, for example 70°F to 67°F", "Heating demand grows with each degree you hold above the outdoor temperature.", saveRange(heat3), rangeOf(heat3), "heat3", "Lower the heating setpoint 3°F"));
    if (profile.home_day === "no") recs.push(rec("Drop the setpoint 6–8°F while everyone is out and at night", "You pay for heat only when someone feels it."));
    if (profile.heating === "heatpump") recs.push(rec("Avoid large thermostat jumps so emergency heat does not switch on", "Backup electric strips cost 2–3 times more per unit of heat."));
    recs.push(rec("Seal drafts around doors and windows, and close the fireplace damper", "Warm air you pay for escapes there."));
    cards.push(card({
      id: "heating", icon: "🔥", tag: "Heating", severity: cost >= 300 ? "medium" : "low",
      title: `Heating adds about ${usd(cost)} a year`,
      impact_usd: cost, impact_note: "per year, weather-driven",
      pattern: `Heating is ${num(eu.heating_percent, 0)}% of your electricity and peaks around ${monthsOf("hdd") || "winter"}.`,
      context: `Each degree-day below 65°F adds about ${num(h, 2)} kWh. On a 25°F day (40 degree-days) that is roughly ${num(h * 40, 0)} kWh, or ${usd(h * 40 * rate)}.`,
      recommendations: recs.slice(0, 4), confidence: hasWeather ? "High" : "Moderate", ask: "How can I cut my heating cost?"
    }));
  }

  // 5. Running high lately -------------------------------------------------------------------
  const last3 = rows.slice(-3).filter(r => r.residual_percent !== null);
  if (last3.length === 3) {
    const avg = last3.reduce((s, r) => s + r.residual_percent, 0) / 3;
    const covered = new Set(useFlags.map(f => f.period_start));
    if (avg >= 10 && last3.filter(r => !covered.has(r.period_start)).length >= 2) {
      const extraKwh = last3.reduce((s, r) => s + Math.max(0, r.daily_kwh - r.expected_daily_kwh) * r.billing_days, 0);
      const yoy = analysis.year_over_year;
      const recs = [rec(`Make a list of what started around ${last3[0].period_start}: a new device, guests, a schedule change, working from home, a pool pump or a space heater`, "A steady rise across several bills means something is running more, not a one-time event.")];
      if (profile.ev === "yes") recs.push(rec("Check when you started or increased EV charging", "A home charger is one of the few things that can raise every bill by 10–20%."));
      if (profile.home_day === "yes") recs.push(rec("Look at daytime loads: computers, a second monitor, a space heater or an extra AC zone", "Working from home moves a lot of use into the hours the house used to sit idle."));
      recs.push(rec("Re-run this scan after one change at a time", "Change one thing per month so you can see which one moved the bill."));
      cards.push(card({
        id: "running-high", icon: "📈", tag: "Trend", severity: avg >= 20 ? "high" : "medium",
        title: `Your last 3 bills ran ${num(avg, 0)}% above normal`,
        impact_usd: extraKwh * rate, impact_note: "extra over those 3 bills",
        pattern: `${last3.map(r => `${r.period_start.slice(5, 7)}/${r.period_start.slice(2, 4)} ${r.residual_percent > 0 ? "+" : ""}${num(r.residual_percent, 0)}%`).join(", ")} against expected use for the weather.`,
        context: yoy && yoy.daily_use_change_percent !== null ? `Compared with a year ago, your daily use is ${yoy.daily_use_change_percent > 0 ? "up" : "down"} ${num(Math.abs(yoy.daily_use_change_percent), 1)}%, so ${Math.abs(yoy.daily_use_change_percent) < 5 ? "most of this is seasonal change you have had before" : "this is a new pattern"}.` : "Several bills in a row above expected means something changed in the home, not a single event.",
        recommendations: recs.slice(0, 4), confidence: hasWeather ? "High" : "Moderate", ask: "My last three bills are higher than expected. What probably changed?"
      }));
    }
  }

  // 6. Rising price per kWh ------------------------------------------------------------------
  const priced = rows.filter(r => r.cost_per_kwh > 0 && !r.price_flag);
  if (priced.length >= 8) {
    const med = a => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
    const recent = med(priced.slice(-3).map(r => r.cost_per_kwh)), before = med(priced.slice(0, -3).map(r => r.cost_per_kwh));
    const change = ((recent - before) / before) * 100;
    if (change >= 10) {
      cards.push(card({
        id: "rate-up", icon: "🏷️", tag: "Price", severity: "medium",
        title: `You are paying ${num(change, 0)}% more per kWh than before`,
        impact_usd: (recent - before) * yearKwh, impact_note: "per year at the new price",
        pattern: `Your recent bills average $${num(recent, 3)} per kWh against $${num(before, 3)} earlier.`,
        context: "Usage did not cause this; the rate, a fuel or energy-cost adjustment, or fixed charges did. The same kWh simply cost more.",
        recommendations: [
          rec("Check whether an introductory or fixed rate ended, and compare it with other plans for your address", "A plan that renewed at a variable rate is the most common reason for this jump."),
          rec("If your plan has time-of-use pricing, move the dryer, dishwasher and EV charging to the cheapest hours", "That is the usage change that lowers a rate-driven bill.", null),
          rec("Look at the fixed charges: with low use they are a larger share of each bill", "Fixed fees cannot be cut by saving energy, so judge savings on the per-kWh part only.")
        ], confidence: "Moderate", ask: "Why is my price per kWh going up and what can I do?"
      }));
    }
  }

  // 7. Nothing found ---------------------------------------------------------------------------
  if (!w.flagged_periods.length) {
    const best = [["cooling setpoint", cool3, "Raise the cooling setpoint 3°F"], ["heating setpoint", heat3, "Lower the heating setpoint 3°F"]].find(([, e]) => e && !e.error);
    cards.unshift(card({
      id: "all-clear", icon: "✅", tag: "All clear", severity: "good",
      title: "No hidden waste found in your usage pattern",
      pattern: `Every billing period is within the normal range for ${hasWeather ? "its weather" : "its time of year"}, and no bill has an odd price.`,
      context: hasWeather ? "The comparison already accounts for hot and cold weather, so normal summers and winters are not counted as waste." : "Add your city on the Overview tab for a weather-adjusted check that catches smaller problems.",
      recommendations: best ? [rec(best[2], "It is the largest change available from your own data.", saveRange(best[1]))] : []
    }));
  }

  cards.sort((a, b) => SEV_ORDER[a.severity] - SEV_ORDER[b.severity] || (b.impact_usd || 0) - (a.impact_usd || 0));
  const shown = cards.slice(0, 8);
  // Potential savings: each distinct action once, so the same tip shown on two cards is not double counted.
  const seen = new Map();
  shown.forEach(c => c.recommendations.forEach(r => { if (r.usd && r.key && !seen.has(r.key)) seen.set(r.key, r); }));
  const items = [...seen.values()].map(r => Array.isArray(r.usd) ? { label: r.label || r.action, low: round(r.usd[0]), high: round(r.usd[1]), once: null } : { label: r.label || r.action, low: null, high: null, once: round(r.usd.once) });
  const yr = items.filter(i => i.low !== null);
  const potential = { per_year_low: yr.reduce((t, i) => t + i.low, 0), per_year_high: yr.reduce((t, i) => t + i.high, 0), one_time_max: items.filter(i => i.once).reduce((t, i) => t + i.once, 0), items };
  const n = w.flagged_periods.length;
  const detections = w.flagged_periods.map(f => {
    const kindLabel = f.kind === "price" ? "Price spike" : f.kind === "both" ? "Extra use and high price" : "Extra use";
    const bits = [];
    if (f.kind !== "use") bits.push(`You paid $${num(f.price_per_kwh, 2)} per kWh instead of your usual $${num(rate, 2)}.`);
    if (f.kind !== "price") bits.push(`You used ${num(f.actual_kwh)} kWh, about ${num(f.excess_kwh)} more than expected for the ${hasWeather ? "weather" : "time of year"}${f.percent_above ? ` (${num(f.percent_above, 0)}% higher)` : ""}.`);
    else bits.push(`Your use (${num(f.actual_kwh)} kWh) was normal, so this is a price or billing issue, not something you used.`);
    return { date: fmtDate(f.period_start), period_start: f.period_start, kind: f.kind, label: kindLabel, paid: f.actual_cost, expected: f.typical_cost, extra: f.excess_cost, plain: bits.join(" ") };
  }).sort((a, b) => b.extra - a.extra);
  const summary = {
    hidden_waste_usd: w.excess_cost, flagged: n, level: w.level, profile,
    headline: n ? `${n} bill${n > 1 ? "s" : ""} cost about ${usd(w.excess_cost)} more than they should have` : (w.level === "unknown" ? "Not enough data to check yet" : "No hidden waste found"),
    sub: w.level === "unknown" ? w.verdict : `Checked ${rows.length} bills from ${fmtDate(rows[0].period_start)} to ${fmtDate(rows[rows.length - 1].period_start)}. "Expected" is what your home should cost for ${hasWeather ? "that period's actual weather" : "that time of year"}.${hasWeather ? "" : " Add your city on the first tab for a sharper check."}`,
    detections, potential_savings: potential, weather_matched: hasWeather
  };
  return { cards: shown, summary };
}

// ---------------------------------------------------------------------------------------------
const TIPS = [
  [/refrigerator|fridge|freezer/i, ["Set the fridge to 37°F and the freezer to 0°F", "Vacuum the coils and check the door seal (a dollar bill should resist being pulled out)", "If it is a second or older unit in a garage, compare its running cost with its usefulness"]],
  [/dryer/i, ["Clean the lint filter every load and the vent hose once a year", "Use the moisture-sensor setting instead of a timed cycle", "Dry loads back to back so the heat is not rebuilt, and air-dry on a rack in summer"]],
  [/\bwash(er|ing)/i, ["Wash cold; heating the water is most of a washer's energy", "Run full loads and use the high-spin setting to cut dryer time"]],
  [/dish/i, ["Run only full loads and skip the heated-dry cycle (open the door instead)"]],
  [/\btv\b|television/i, ["Turn off quick-start or instant-on and use eco or low-brightness picture mode", "Plug the TV, console and soundbar into one strip and switch it off at night"]],
  [/microwave/i, ["Use it instead of the oven for small portions; it is far more efficient"]],
  [/piano|keyboard|synth/i, ["Switch it off at the wall when not playing; many keep a power adapter warm all day"]],
  [/water heater/i, ["Lower the tank to 120°F and insulate the first 6 feet of pipe", "Use vacation mode when away more than 2–3 days"]],
  [/air condition|\bac\b|a\/c|heat pump/i, ["Raise the cooling setpoint 3°F and replace the filter every 1–3 months"]],
  [/dehumid/i, ["Set it to 50% humidity rather than the lowest setting and keep doors closed in that room"]],
  [/laptop|computer|desktop|\bpc\b/i, ["Enable sleep after 15 minutes and shut down overnight"]],
  [/console|xbox|playstation|nintendo/i, ["Use energy-saving standby, disable instant-on and fully power off instead of rest mode"]],
  [/\boven\b|range|stove|cooktop/i, ["Use the microwave or a toaster oven for small meals and avoid long preheating"]]
];
const tipsFor = name => (TIPS.find(([re]) => re.test(name)) || [null, []])[1];

// Typical standby draw (watts) per appliance type. These are planning values for a plugged-in, idle device,
// used to ESTIMATE the standby part of each appliance's yearly kWh. They are not measurements.
const STANDBY_W = [
  [/refrigerator|fridge|freezer|router|modem|dehumid|water heater/i, 0],
  [/\btv\b|television/i, 2], [/microwave/i, 2], [/piano|keyboard|synth/i, 3], [/laptop|computer|desktop|\bpc\b/i, 2],
  [/console|xbox|playstation|nintendo/i, 3], [/dryer|\bwash/i, 2], [/dish/i, 2], [/oven|range|stove|cooktop/i, 2],
  [/air condition|\bac\b|heat pump/i, 3], [/speaker|soundbar|stereo|amp/i, 4], [/printer/i, 3]
];
const standbyWatts = name => (STANDBY_W.find(([re]) => re.test(name)) || [null, 1])[1];
// How each type of appliance is typically used (a planning pattern, not the household's own hours).
const SCHEDULE = [
  [/refrigerator|fridge|freezer|router|modem|dehumid|water heater/i, "always"],
  [/\btv\b|television|microwave|laptop|computer|desktop|\bpc\b|console|oven|range|stove|dish|speaker|soundbar|light/i, "daily"],
  [/dryer|\bwash|piano|keyboard|vacuum|iron|printer/i, "weekly"]
];
const scheduleOf = name => (SCHEDULE.find(([re]) => re.test(name)) || [null, "other"])[1];
const SCHEDULE_META = {
  always: { label: "Runs around the clock", note: "On all day, every day. Savings come from a better unit or setting, not from switching it off." },
  daily: { label: "Used most days", note: "Used for a short time each day, then idle. Standby is the easy cut." },
  weekly: { label: "Used a few times a week", note: "Heavy when running, off the rest of the time. Fewer, fuller loads help." },
  other: { label: "Other", note: "No usage pattern known for this appliance." }
};

function buildApplianceAudit({ appliances }) {
  const rate = appliances.summary.avg_rate_per_kwh || 0;
  const total = appliances.summary.tracked_annual_kwh || 0;
  const rows = appliances.appliances.map(a => {
    const annual = a.annual_kwh;
    const standby = Math.min(standbyWatts(a.appliance) * 8.76 * a.quantity, annual * 0.5);
    const over = a.typical ? Math.max(0, (a.annual_kwh_per_unit - a.typical.high) * a.quantity) : 0;
    const avoidable = Math.min(annual, standby + over);
    return {
      appliance: a.appliance, quantity: a.quantity, annual_kwh: annual, annual_cost: round(annual * rate), share: total ? annual / total : 0,
      typical: a.typical ? { low: a.typical.low, high: a.typical.high } : null, status: a.status,
      standby_kwh: round(standby), active_kwh: round(Math.max(0, annual - standby)),
      over_typical_kwh: round(over), avoidable_kwh: round(avoidable), necessary_kwh: round(Math.max(0, annual - avoidable)),
      avoidable_cost: round(avoidable * rate), schedule: scheduleOf(a.appliance)
    };
  });
  const sum = k => rows.reduce((t, r) => t + r[k], 0);
  const groups = ["always", "daily", "weekly", "other"].map(key => {
    const items = rows.filter(r => r.schedule === key);
    const kwh = items.reduce((t, r) => t + r.annual_kwh, 0);
    return { key, ...SCHEDULE_META[key], kwh: round(kwh), cost: round(kwh * rate), share: total ? kwh / total : 0, items: items.map(r => ({ appliance: r.appliance, kwh: r.annual_kwh })) };
  }).filter(g => g.items.length);
  return {
    rate, inventory: rows, schedule: groups,
    totals: {
      annual_kwh: round(total), annual_cost: round(total * rate), standby_kwh: round(sum("standby_kwh")), active_kwh: round(sum("active_kwh")),
      standby_cost: round(sum("standby_kwh") * rate), necessary_kwh: round(sum("necessary_kwh")), necessary_cost: round(sum("necessary_kwh") * rate),
      avoidable_kwh: round(sum("avoidable_kwh")), avoidable_cost: round(sum("avoidable_kwh") * rate)
    },
    notes: {
      standby: "Standby is estimated from the typical idle draw of each type of appliance (for example about 2 W for a TV). It is not measured. A plug-in energy meter gives the real number.",
      avoidable: "Avoidable use = estimated standby you can switch off, plus any use above the typical top for that type of appliance. Everything else is counted as necessary."
    }
  };
}

function buildApplianceCards({ appliances, analysis, toolbox, profile: rawProfile }) {
  const profile = cleanProfile(rawProfile);
  const rate = appliances.summary.avg_rate_per_kwh || 0;
  const cards = [];
  const list = appliances.appliances;

  for (const a of list) {
    const perUnit = a.annual_kwh_per_unit, typ = a.typical;
    const above = a.status === "above";
    const top = list.indexOf(a) < 3 && a.annual_kwh >= 100;
    if (!above && !top) continue;
    const overKwh = above && typ ? (perUnit - typ.high) * a.quantity : 0;
    const cost = a.annual_kwh * rate;
    const recs = [];
    if (above) recs.push(rec("Plug it into an energy meter for a week and enter the real number", "", `up to ${usd(overKwh * rate)} a year if it turns out to be normal`, [0, overKwh * rate], `meter-${a.appliance}`));
    tipsFor(a.appliance).slice(0, above ? 1 : 2).forEach((t, i) => recs.push(rec(t, "", i === 0 ? `about ${usd(cost * 0.15)} a year if you use it 15% less` : null, i === 0 ? [cost * 0.15 * 0.5, cost * 0.15] : null, i === 0 ? `habit-${a.appliance}` : null)));
    if (profile.people && /dryer|wash/i.test(a.appliance) && ["3-4", "5+"].includes(profile.people)) recs.push(rec("Do fewer, fuller laundry loads on a set schedule", ""));
    if (!recs.length) recs.push(rec("Measure it with a plug-in energy meter for a week", ""));
    const shareHome = a.share_of_household !== null ? `${num(a.share_of_household * 100, 1)}% of your home's electricity` : `${num(a.share_of_tracked * 100, 0)}% of your listed appliances`;
    cards.push(card({
      id: `app-${a.appliance}`, icon: above ? "⚠️" : "🔎", tag: above ? "Looks too high" : "Big user", severity: above ? "high" : "medium",
      title: above ? `${a.appliance} uses more than most` : `${a.appliance} is a big user`,
      impact_usd: above ? overKwh * rate : cost, impact_note: above ? "a year could be saved" : "a year to run",
      short: above
        ? `A typical ${typ.label.toLowerCase()} uses ${typ.low}–${typ.high} kWh a year. Yours is ${num(perUnit)}. Either it really draws more, or the number you entered is too high.`
        : `It makes up ${shareHome}${typ ? `, and that is normal for this type of appliance` : ""}. Small habit changes here add up.`,
      pattern: "", context: "", recommendations: recs.slice(0, 3), confidence: /estimat/i.test(a.data_type) ? "Low" : "Moderate", ask: `Is ${a.appliance} wasting energy and what should I change?`
    }));
  }

  const share = appliances.summary.tracked_share_of_household;
  if (share !== null && share < 0.6) {
    const miss = appliances.missing_loads || [];
    const recs = [];
    if (profile.cooling && profile.cooling !== "none") recs.push(rec("Add your air conditioner or heat pump", ""));
    if (profile.ev === "yes") recs.push(rec("Add your EV charger and its yearly kWh", ""));
    recs.push(rec(`Add the bigger items you own: ${miss.slice(0, 3).join(", ") || "water heater, dishwasher, lighting"}`, ""));
    cards.push(card({
      id: "coverage", icon: "🧩", tag: "Missing loads", severity: "medium",
      title: `Your list covers only ${num(share * 100, 0)}% of your electricity`,
      short: `You listed ${num(appliances.summary.tracked_annual_kwh)} kWh a year, but your home uses ${num(appliances.household.annual_kwh)}. The biggest users, like heating, cooling and water heating, are not on the list yet.`,
      pattern: "", context: "", recommendations: recs.slice(0, 3), confidence: "Moderate", ask: "What big loads am I probably missing?"
    }));
  }

  if (!cards.length) cards.push(card({
    id: "app-ok", icon: "✅", tag: "All clear", severity: "good", title: "Your appliance list looks reasonable",
    short: `${list.length} appliances listed, all inside typical ranges. Add more appliances to explain more of your bill.`, pattern: "", context: "", recommendations: []
  }));
  cards.sort((a, b) => SEV_ORDER[a.severity] - SEV_ORDER[b.severity] || (b.impact_usd || 0) - (a.impact_usd || 0));
  return { cards: cards.slice(0, 6), audit: buildApplianceAudit({ appliances }), summary: { profile } };
}

module.exports = { buildWasteCards, buildApplianceCards, buildApplianceAudit, cleanProfile, PROFILE_OPTIONS };
