local art = require("art")

local fx = {}

fx.text = {
	en = {
		["fx.percent"] = "{n}%",
		["fx.used.5h"] = "This chat used {n}% of the 5-hour limit",
		["fx.used.week"] = "This chat used {n}% of the weekly limit",
		["fx.used.month"] = "This chat used {n}% of the monthly limit",
		["fx.pace.5h"] = "At its speed of the last 30 minutes, this chat uses {n}% of the 5-hour limit in 5 hours",
		["fx.pace.week"] = "At its speed of the last 30 minutes, this chat uses {n}% of the weekly limit in 5 hours",
		["fx.pace.month"] = "At its speed of the last 30 minutes, this chat uses {n}% of the monthly limit in 5 hours",
		["fx.running"] = "{n} running",
		["fx.share"] = "{n}% of everything spent in this window",
		["fx.sub"] = "1 subagent running",
		["fx.subs"] = "{n} subagents running",
		["fx.cut"] = "The reply was cut off",
	},
	tr = {
		["fx.percent"] = "%{n}",
		["fx.used.5h"] = "Bu sohbet 5 saatlik limitin %{n} kadarını yedi",
		["fx.used.week"] = "Bu sohbet haftalık limitin %{n} kadarını yedi",
		["fx.used.month"] = "Bu sohbet aylık limitin %{n} kadarını yedi",
		["fx.pace.5h"] = "Son 30 dakikanın hızıyla bu sohbet 5 saatte 5 saatlik limitin %{n} kadarını yer",
		["fx.pace.week"] = "Son 30 dakikanın hızıyla bu sohbet 5 saatte haftalık limitin %{n} kadarını yer",
		["fx.pace.month"] = "Son 30 dakikanın hızıyla bu sohbet 5 saatte aylık limitin %{n} kadarını yer",
		["fx.running"] = "{n} çalışıyor",
		["fx.share"] = "Bu dönemde harcananın %{n} kadarı bu projede",
		["fx.sub"] = "1 alt ajan çalışıyor",
		["fx.subs"] = "{n} alt ajan çalışıyor",
		["fx.cut"] = "Yanıt yarım kaldı",
	},
}

-- How long a transition's class and nodes stay; its keyframes in fx.css end before that.
local MS = table.freeze({
	work = 1100,
	wait = 1100,
	done = 2100,
	err = 1200,
	bg = 600,
	new = 1100,
	ignite = 900,
	cool = 1900,
	freeze = 1800,
	thaw = 1200,
	paint = 1400,
	-- Its wave takes 460 ms; the rest covers the way to the model that no longer has the color.
	unpaint = 1400,
	grow = 900,
})

-- Tern allows 64 waiting timers per instance, and the other units need some.
local MAX_WAITS = 16
-- Where a wave starts when the color was not picked with the pointer.
local EDGE_PX = 14
local MAX_DOTS = 6

local LAYER = table.freeze({ work = "oc-gl", wait = "oc-wm", err = "oc-er", done = "oc-dn", bg = "oc-bgx" })

local FLAME = table.freeze({ class = "oc-flame", svg = art.flame, ["aria-hidden"] = "true" })
local FLAKE = table.freeze({ class = "oc-flake", svg = art.flake, ["aria-hidden"] = "true" })

local function moves(m): boolean
	return m.motion and m.opts.fxAll
end

local function shows(opts): boolean
	return opts.fxAll and opts.fxState
end

-- ----------------------------------------------------------- transitions

-- `c.s.fx` holds the running transitions by chat or project id. An id has at most one of each set, so a newer one
-- replaces the older, and a timer clears only the transitions it was started for.
local function play(c, batch: { any }, set: string, id: string, kind: string, more: { [string]: any }?)
	local s = c.s.fx
	s.count += 1
	local one: any = more or {}
	one.kind, one.n, one.set, one.id = kind, s.count, s[set], id
	s[set][id] = one
	table.insert(batch, one)
end

local function run(c, batch: { any })
	if #batch == 0 then
		return
	end
	local s, ms = c.s.fx, 0
	for _, one in batch do
		ms = math.max(ms, MS[one.kind])
	end
	s.waits += 1
	-- No owner: a row can leave the tree and come back while it plays, and must not start over then.
	c.ui.after(ms, function()
		s.waits -= 1
		local over = false
		for _, one in batch do
			if one.set[one.id] == one then
				one.set[one.id] = nil
				over = true
			end
		end
		if over then
			c.set({})
		end
	end)
end

-- Above 0 is fire, below 0 is ice.
local function warmth(chat): number
	return chat.hot or -(chat.cold or 0)
end

function fx.changed(c)
	local m, prev, s = c.m, c.prev, c.s.fx
	if s.state == nil then
		s.state, s.heat, s.paint, s.group = {}, {}, {}, {}
		s.count, s.waits = 0, 0
	end
	if
		prev == nil
		or prev.status ~= "ready"
		or m.status ~= "ready"
		or not moves(m)
		or s.waits >= MAX_WAITS
	then
		table.clear(s.state)
		table.clear(s.heat)
		table.clear(s.paint)
		table.clear(s.group)
		return
	end

	local opts, batch = m.opts, {}
	for id, chat in m.chats do
		local was = prev.chats[id]
		if was == nil then
			if id == m.sel and id ~= prev.sel and chat.tab and chat.age == 0 then
				play(c, batch, "state", id, "new")
			end
			continue
		end

		if chat.st ~= was.st then
			if opts.fxState and LAYER[chat.st] then
				play(c, batch, "state", id, chat.st)
			else
				s.state[id] = nil
			end
		end

		local now, before = warmth(chat), warmth(was)
		if now > 0 and now > before then
			play(c, batch, "heat", id, "ignite")
		elseif now < 0 and now < before then
			play(c, batch, "heat", id, "freeze")
		elseif before > 0 and now <= 0 then
			play(c, batch, "heat", id, "cool", { from = before })
		elseif before < 0 and now >= 0 then
			play(c, batch, "heat", id, "thaw", { from = -before })
		end

		-- A color picked in our menu is already on its way; this one was changed elsewhere.
		if chat.color ~= was.color and opts.colors and opts.fxColor and not s.paint[id] then
			play(c, batch, "paint", id, if chat.color then "paint" else "unpaint", {
				color = chat.color,
				from = was.color,
				x = EDGE_PX,
			})
		end
	end

	local blazes = {}
	for _, project in prev.projects do
		blazes[project.id] = project.blaze or 0
	end
	for _, project in m.projects do
		local before = blazes[project.id]
		if before and (project.blaze or 0) > before then
			play(c, batch, "group", project.id, "grow")
		end
	end
	run(c, batch)
end

-- The color a row shows: the picked one from the click on, before the model has it.
local function shade(c, chat): string?
	if not c.m.opts.colors then
		return nil
	end
	local wave = c.s.fx.paint[chat.id]
	if wave then
		return wave.color
	end
	return chat.color
end

-- Starts the wave from `x` px inside the row; "" removes the color. The caller renders.
function fx.paint(c, chatId: string, color: string, x: number?)
	local m, chat = c.m, c.m.chats[chatId]
	if not (chat and moves(m) and m.opts.fxColor and m.opts.colors) or c.s.fx.waits >= MAX_WAITS then
		return
	end
	local from, to = shade(c, chat), if color ~= "" then color else nil
	if from == to then
		return
	end
	local batch = {}
	play(c, batch, "paint", chatId, if to then "paint" else "unpaint", {
		color = to,
		from = from,
		x = math.max(0, math.round(x or EDGE_PX)),
	})
	run(c, batch)
end

-- A snoozed row is a closed copy of its chat: the chat's own transition is not for it.
local function entrance(c, chat)
	local one = c.s.fx.state[chat.id]
	return if one and (one.kind == chat.st or one.kind == "new") then one else nil
end

-- ------------------------------------------------------------------ rows

-- Declares `parts` once under a box keyed `key`, and again only when `level` changes. A part key names its level,
-- because a node keeps its old drawing when a part without one takes its place.
local function draw(c, parent, key: string, class: string, level: number, parts: { any })
	local k = c.k
	local box = k.el(parent, key, "span", { class = class })
	if not k.memo(box, level) then
		for i, part in parts do
			k.el(box, level .. "-" .. i, "span", part)
		end
	end
end

-- Changes whenever something `fx.row`, `fx.glyph` or `fx.chip` draws starts or stops playing.
function fx.rowClass(c, chat): string
	local m, s, id = c.m, c.s.fx, chat.id
	local opts, hot, cold = m.opts, chat.hot, chat.cold
	local class = "oc-st-" .. chat.st
	if chat.st == "work" and (hot or 0) < 2 and moves(m) and opts.fxState then
		class ..= " oc-busy"
	end
	local color = shade(c, chat)
	if color then
		class ..= " oc-tint oc-c-" .. color
	end
	if hot then
		class ..= " oc-hot" .. hot
	elseif cold then
		class ..= " oc-cold oc-cold" .. cold
		if opts.tag == "always" or (opts.tag == "diff" and chat.prof ~= m.profile) then
			class ..= " oc-tg"
		end
	end
	local state, heat, wave = entrance(c, chat), s.heat[id], s.paint[id]
	if state then
		class ..= " oc-fx-" .. state.kind
	end
	if heat then
		class ..= " oc-t-" .. heat.kind
	end
	if wave then
		class ..= " oc-fx-" .. wave.kind
	end
	return class
end

function fx.row(c, node, chat)
	local k, m, s, id = c.k, c.m, c.s.fx, chat.id
	local hot, cold = chat.hot, chat.cold
	local color = shade(c, chat)
	local state, heat, wave = entrance(c, chat), s.heat[id], s.paint[id]
	local fire = hot or (heat and heat.kind == "cool" and heat.from)
	local ice = cold or (heat and heat.kind == "thaw" and heat.from)

	local layer = nil
	-- The light passing over a working row is nothing but motion.
	if shows(m.opts) and (chat.st ~= "work" or m.motion) then
		layer = LAYER[chat.st]
	end

	if color or layer or hot or ice or state or heat or wave then
		local lay = k.el(node, "lay", "span", {
			class = "oc-lay",
			["--oc-x"] = if wave then wave.x .. "px" else nil,
		})
		if wave and wave.from then
			local role = if wave.color then "oc-was" else "oc-gone"
			k.el(lay, "from-" .. wave.n, "i", { class = "oc-pt " .. role .. " oc-c-" .. wave.from })
		end
		if color then
			if wave then
				k.el(lay, "pt-" .. wave.n, "i", { class = "oc-pt oc-new" })
			else
				k.el(lay, "pt", "i", { class = "oc-pt" })
			end
		end
		if layer then
			k.el(lay, layer, "i", { class = layer })
		end
		if hot then
			k.el(lay, "ht", "i", { class = "oc-ht" })
		end
		if ice then
			draw(c, lay, "ice", "oc-ice", ice, art.ice(ice))
		end
		if heat then
			k.el(lay, "tf-" .. heat.n, "i", { class = "oc-tf" })
		end
		if wave and wave.color then
			k.el(lay, "rp-" .. wave.n, "i", { class = "oc-rp" })
		end
		if state and (state.kind == "done" or state.kind == "err") then
			k.el(lay, "fl-" .. state.n, "i", { class = "oc-fl" })
		end
		local shine = state or (wave and wave.color and wave)
		if shine and shine.kind ~= "err" then
			k.el(lay, "shn-" .. shine.n, "i", { class = "oc-shn" })
		end
	end

	if fire then
		draw(c, node, "fire", "oc-fire", fire, art.fire(fire))
		if hot and hot > 1 then
			draw(c, node, "embers", "oc-embers", hot, art.embers(hot))
		end
	end
	if cold == 3 then
		draw(c, node, "icl", "oc-icl", 1, art.icicles)
	end
	if ice == 3 then
		k.el(node, "snow", "span", { class = "oc-snow", svg = art.snow })
	end
	if heat and heat.kind == "thaw" then
		draw(c, node, "shd-" .. heat.n, "oc-shd", 1, art.shards)
	elseif heat and heat.kind == "cool" then
		draw(c, node, "smk-" .. heat.n, "oc-smk", 1, art.smoke)
	end
end

function fx.glyph(c, parent, key, chat)
	local k, st = c.k, chat.st
	if not LAYER[st] then
		return
	end
	local node = k.el(parent, key, "span", { class = "oc-g oc-g-" .. st, ["aria-hidden"] = "true" })
	if st == "work" then
		k.el(k.el(node, "spin", "i", { class = "oc-spin" }), "arc", "i", { class = "oc-arc" })
	elseif st == "done" then
		local burst = entrance(c, chat)
		if burst and burst.kind == "done" then
			k.el(node, "check-" .. burst.n, "span", { class = "oc-check", svg = art.check })
			draw(c, node, "sparks-" .. burst.n, "oc-sparks", 1, art.sparks)
		end
		k.el(node, "dot", "i", { class = "oc-unseen" })
	else
		if st == "wait" and shows(c.m.opts) then
			k.el(node, "ping", "i", { class = "oc-ping" })
			k.el(node, "ping2", "i", { class = "oc-ping oc-ping2" })
		end
		k.el(node, st, "span", { class = "oc-gs", svg = art[st] })
	end
end

function fx.line(c, parent, key, chat)
	local k, opts, subs = c.k, c.m.opts, chat.subs
	local node = k.el(parent, key, "span", { class = "oc-says" })
	local text
	if chat.st == "work" then
		if shows(opts) then
			local dots = k.el(node, "dots", "span", { class = "oc-ags", ["aria-hidden"] = "true" })
			for i = 1, math.min(subs, MAX_DOTS) do
				k.el(dots, i, "i", { ["--oc-i"] = i - 1 })
			end
		end
		text = if subs == 1 then c.t("fx.sub") else c.t("fx.subs", { n = subs })
	else
		text = if chat.line then chat.line.s else c.t("fx.cut")
	end
	k.el(node, "text", "span", { text = text })
end

function fx.chip(c, parent, key, chat)
	local k = c.k
	if chat.hot then
		local kind = "5h"
		for _, acct in c.m.accounts do
			if acct.id == chat.acct then
				kind = acct.kind
			end
		end
		local node = k.el(parent, key, "span", {
			class = "oc-hc",
			title = c.t((if c.m.opts.fireBy == "pace" then "fx.pace." else "fx.used.") .. kind, { n = chat.use }),
		})
		k.el(node, "flame", "span", FLAME)
		k.el(node, "n", "span", { text = c.t("fx.percent", { n = chat.use }) })
	elseif chat.cold then
		local node = k.el(parent, key, "span", { class = "oc-cc" })
		k.el(node, "flake", "span", FLAKE)
		k.el(node, "n", "span", { text = c.time(chat.age) })
	end
end

-- -------------------------------------------------------------- projects

function fx.groupClass(c, project): string
	local blaze = project.blaze or 0
	if blaze == 0 then
		return ""
	end
	local class = "oc-bz oc-bz" .. blaze
	if blaze > 1 and moves(c.m) then
		class ..= " oc-molten"
	end
	if c.s.fx.group[project.id] then
		class ..= " oc-t-grow"
	end
	return class
end

function fx.group(c, node, project)
	local blaze = project.blaze or 0
	if blaze == 0 then
		return
	end
	if blaze > 1 then
		c.k.el(node, "haze", "i", { class = "oc-haze" })
	end
	draw(c, node, "lava", "oc-lava", blaze, art.lava(blaze))
	local growth = c.s.fx.group[project.id]
	if growth then
		c.k.el(node, "flare-" .. growth.n, "i", { class = "oc-flare" })
	end
end

function fx.groupChip(c, parent, key, project)
	if (project.blaze or 0) == 0 then
		return
	end
	local k = c.k
	local text = c.t("fx.percent", { n = project.share })
	if project.running > 0 then
		text = c.t("fx.running", { n = project.running }) .. " · " .. text
	end
	local node = k.el(parent, key, "span", { class = "oc-bc", title = c.t("fx.share", { n = project.share }) })
	k.el(node, "flame", "span", FLAME)
	k.el(node, "n", "span", { text = text })
end

-- ------------------------------------------------------------ card, ring

function fx.card(c, node)
	if shows(c.m.opts) then
		c.k.el(node, "beam", "i", { class = "oc-beam" })
	end
	c.k.el(node, "in", "i", { class = "oc-in" })
end

function fx.ring(c, parent, key, pct: number?, level: number?, size: number)
	local filled = pct ~= nil and pct > 0
	local class = "oc-ring"
	if level == 2 then
		class ..= " oc-ring-hi"
	elseif level == 1 then
		class ..= " oc-ring-mid"
	end
	return c.k.el(parent, key, "span", {
		class = class,
		["aria-hidden"] = "true",
		["--oc-size"] = size .. "px",
		["--oc-arc"] = if filled then string.format("%.2f", art.arc(size, pct)) else nil,
		svg = art.ring(size, filled),
	})
end

return fx
