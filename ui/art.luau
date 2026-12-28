-- The drawings of fx.luau. A part is a frozen props table for `kit.el`: `svg` markup, or a class with the custom
-- properties fx.css places and times it by. Live SVG takes no `style`, so a part that moves on its own is an element.

local icons = require("icons")

local art = {}

local function drawing(box: string, body: string, attrs: string?): string
	return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="'
		.. box
		.. '"'
		.. (if attrs then " " .. attrs else "")
		.. ">"
		.. body
		.. "</svg>"
end

-- The same numbers for a seed every time, so a chat's fire keeps its shape.
local function seeded(s: number): () -> number
	return function()
		s = s * 16807 % 2147483647
		return s / 2147483647
	end
end

local function px(n: number): string
	return string.format("%.1fpx", n)
end

local function percent(n: number): string
	return string.format("%.1f%%", n)
end

-- One list of parts per level, made on first use and shared by every row.
local function perLevel(make: (parts: { any }, level: number) -> ())
	local made = {}
	return function(level: number): { any }
		local parts = made[level]
		if parts == nil then
			parts = {}
			make(parts, level)
			for _, part in parts do
				table.freeze(part)
			end
			made[level] = table.freeze(parts)
		end
		return parts
	end
end

-- ------------------------------------------------------------------ fire

-- A row of `n` flames, 200 wide on a 40 high box. Both ends stand at 31, so two copies side by side have no seam.
local function wall(n: number, seed: number): string
	local r = seeded(seed)
	local widths, sum = table.create(n), 0
	for i = 1, n do
		widths[i] = 0.7 + r() * 0.8
		sum += widths[i]
	end
	local d = { "M0 40V31" }
	local x, foot = 0, 31
	for i, width in widths do
		local w = width / sum * 200
		local h = 15 + r() * 24
		local y = 40 - h
		local tip = x + w * (0.5 + r() * 0.4)
		local rest = if i == n then 31 else 27 + r() * 8
		table.insert(
			d,
			string.format(
				"C%.1f %.1f %.1f %.1f %.1f %.1fC%.1f %.1f %.1f %.1f %.1f %.1f",
				x + w * 0.34,
				foot + 1,
				x + w * 0.08,
				y + h * 0.44,
				tip,
				y,
				tip - w * 0.12,
				y + h * 0.32,
				x + w * 1.06,
				y + h * 0.4,
				x + w,
				rest
			)
		)
		x += w
		foot = rest
	end
	table.insert(d, "V40Z")
	return table.concat(d)
end

-- Layer `k` (1 at the back): `n` flames, `h` px high, one sway in `sway` ms, one drift in `drift` ms.
local function flames(parts: { any }, k: number, n: number, h: number, sway: number, drift: number)
	local path = '<path d="' .. wall(n, k * 97 + n) .. '"/>'
	table.insert(parts, {
		class = "oc-fw oc-f" .. k .. (if k % 2 == 0 then " oc-rev" else ""),
		["--oc-h"] = h .. "px",
		["--oc-d"] = sway,
		["--oc-s"] = drift,
		svg = drawing("0 0 400 40", path .. '<g transform="translate(200)">' .. path .. "</g>", 'preserveAspectRatio="none"'),
	})
end

-- `n` loose flames between `from` and `to` percent of the width.
local function licks(parts: { any }, n: number, up: number, w: number, from: number, to: number, seed: number)
	local r = seeded(seed)
	for i = 0, n - 1 do
		local size = 0.7 + r() * 0.7
		local time = 560 + r() * 620
		local left = from + (to - from) * (i + r() * 0.9) / n
		local rise = up * (0.55 + r() * 0.75)
		local aside = r() * 10 - 5
		table.insert(parts, {
			class = "oc-lick",
			["--oc-l"] = percent(left),
			["--oc-w"] = px(w * size),
			["--oc-up"] = px(-rise),
			["--oc-dx"] = px(aside),
			["--oc-d"] = math.round(time),
			["--oc-o"] = math.round(r() * time),
		})
	end
end

local function embers(parts: { any }, n: number, up: number, from: number, to: number, seed: number)
	local r = seeded(seed)
	for _ = 1, n do
		local time = 1100 + r() * 1300
		local left = from + (to - from) * r()
		local rise = up * (0.6 + r() * 0.6)
		local aside = r() * 26 - 13
		table.insert(parts, {
			class = "oc-ember",
			["--oc-l"] = percent(left),
			["--oc-up"] = px(-rise),
			["--oc-dx"] = px(aside),
			["--oc-d"] = math.round(time),
			["--oc-o"] = math.round(r() * time),
		})
	end
end

art.fire = perLevel(function(parts, level)
	if level == 1 then
		flames(parts, 1, 17, 17, 620, 11000)
		flames(parts, 2, 19, 12, 470, 8000)
		flames(parts, 3, 23, 6, 360, 6000)
	elseif level == 2 then
		flames(parts, 1, 15, 30, 560, 9000)
		licks(parts, 6, 26, 5, 30, 98, 19)
		flames(parts, 2, 17, 21, 430, 6500)
		flames(parts, 3, 21, 11, 330, 5000)
	else
		flames(parts, 1, 13, 50, 480, 7000)
		licks(parts, 11, 40, 7, 4, 98, 43)
		flames(parts, 2, 16, 34, 370, 5000)
		flames(parts, 3, 19, 17, 290, 3800)
		flames(parts, 4, 24, 8, 230, 3000)
	end
end)

-- What flies off a burning row; level 1 is too small for it.
art.embers = perLevel(function(parts, level)
	if level == 2 then
		embers(parts, 4, 26, 20, 92, 5)
	elseif level == 3 then
		embers(parts, 11, 50, 3, 97, 23)
	end
end)

-- A burning project: the stream at its left edge, then the sparks around it.
art.lava = perLevel(function(parts, level)
	table.insert(parts, { class = "oc-flow" })
	embers(parts, ({ 3, 5, 9 })[level], ({ 40, 60, 90 })[level], -60, 160, 29)
end)

art.smoke = {}
for i, left in { 18, 38, 57, 76, 90 } do
	art.smoke[i] = table.freeze({ class = "oc-puff", ["--oc-l"] = left .. "%", ["--oc-i"] = i - 1 })
end

-- ------------------------------------------------------------------- ice

-- `n` frost branches from a corner, each with six pairs of barbs.
local function fern(at: string, n: number, length: number, seed: number)
	local r = seeded(seed)
	local d = {}
	for k = 0, n - 1 do
		local angle = math.rad(5 + 78 * (k + 0.4) / n + (r() - 0.5) * 9)
		local l = length * (if angle < 0.5 then 1.2 else 0.62) * (0.7 + r() * 0.5)
		local dx, dy = math.cos(angle) * l, math.sin(angle) * l
		table.insert(d, string.format("M0 0L%.1f %.1f", dx, dy))
		for step = 0, 5 do
			local t = 0.22 + 0.13 * step
			local barb = l * 0.26 * (1.05 - t)
			for _, side in { -0.92, 0.92 } do
				table.insert(
					d,
					string.format(
						"M%.1f %.1fl%.1f %.1f",
						dx * t,
						dy * t,
						math.cos(angle + side) * barb,
						math.sin(angle + side) * barb
					)
				)
			end
		end
	end
	return {
		class = "oc-fern oc-" .. at,
		svg = drawing("0 0 150 60", '<path d="' .. table.concat(d) .. '"/>', 'fill="none"'),
	}
end

local function face(name: string, height: number, points: { { number } }): string
	local list = table.create(#points)
	for i, point in points do
		list[i] = string.format("%.1f,%.1f", point[1], height - point[2])
	end
	return '<polygon class="oc-face-' .. name .. '" points="' .. table.concat(list, " ") .. '"/>'
end

-- Crystals `{x, width, height, lean}` standing on the lower edge, each with a lit, a dark and a bright face.
local function cluster(at: string, width: number, height: number, crystals: { { number } })
	local faces = {}
	for _, crystal in crystals do
		local x, w, h, lean = crystal[1], crystal[2], crystal[3], crystal[4]
		local a, b, mid = x - w / 2, x + w / 2, x + w * 0.1
		local tip, inner = { x + lean, h }, { mid + lean * 0.6, h * 0.6 }
		local left = { a + lean * 0.74, h * 0.74 }
		table.insert(faces, face("a", height, { { a, 0 }, left, tip, inner, { mid, 0 } }))
		table.insert(faces, face("b", height, { { mid, 0 }, inner, tip, { b + lean * 0.68, h * 0.68 }, { b, 0 } }))
		table.insert(faces, face("c", height, { left, tip, inner }))
	end
	return { class = "oc-cry oc-" .. at, svg = drawing("0 0 " .. width .. " " .. height, table.concat(faces)) }
end

local function big()
	return cluster("k1", 84, 31, {
		{ 12, 8, 13, -6 },
		{ 70, 8, 15, 7 },
		{ 23, 10, 21, -4 },
		{ 58, 10, 23, 5 },
		{ 34, 11, 27, -2 },
		{ 46, 13, 31, 2 },
	})
end

local function small(at: string)
	return cluster(at, 46, 15, { { 8, 7, 8, -3 }, { 38, 7, 9, 3 }, { 17, 8, 12, -2 }, { 28, 9, 15, 1 } })
end

art.ice = perLevel(function(parts, level)
	if level == 1 then
		table.insert(parts, fern("br", 4, 44, 9))
		table.insert(parts, small("k2"))
	elseif level == 2 then
		table.insert(parts, fern("tr", 4, 50, 3))
		table.insert(parts, big())
	else
		table.insert(parts, fern("tr", 5, 60, 3))
		table.insert(parts, small("k3"))
		table.insert(parts, big())
	end
end)

do
	local TOP = "M0 5Q30 .5 70 2T150 1.5T236 2.2T300 1.2Q324 1.5 332 5"
	local n, r = 15, seeded(11)
	local function drift(class: string, low: number, high: number): string
		local d = { TOP }
		for i = n, 1, -1 do
			local dip = low + r() * (high - low)
			local rest = 4.5 + r() * 1.5
			table.insert(d, string.format("Q%.1f %.1f %.1f %.1f", (i - 0.5) * 332 / n, dip, (i - 1) * 332 / n, rest))
		end
		return '<path class="' .. class .. '" d="' .. table.concat(d) .. 'Z"/>'
	end
	local shade = drift("oc-snow-s", 8, 12)
	art.snow = drawing("0 0 332 10", shade .. drift("oc-snow-w", 5, 9), 'preserveAspectRatio="none"')
end

art.icicles = {}
do
	local r = seeded(71)
	for i = 1, 17 do
		local size = r()
		art.icicles[i] = table.freeze({
			class = "oc-icicle",
			["--oc-l"] = percent(1 + 96 * (i - 1 + r() * 0.7) / 17),
			["--oc-w"] = px(3 + size * 4),
			["--oc-h"] = px(3 + size * size * 12),
		})
	end
end

-- What rises and falls on the hover card keeps to the margins beside its text.
local function beside(n: number, class: string, up: number, time: number, seed: number): { any }
	local r, parts = seeded(seed), {}
	for i = 1, n do
		local left = if i % 2 == 0 then 97.7 + r() * 1.2 else 0.4 + r() * 1.2
		local rise, aside, took = up * (0.5 + r() * 0.6), r() * 5 - 2.5, time * (0.8 + r() * 0.6)
		parts[i] = {
			class = class,
			["--oc-l"] = percent(left),
			["--oc-up"] = px(-rise),
			["--oc-dx"] = px(aside),
			["--oc-d"] = math.round(took),
			["--oc-o"] = math.round(r() * took),
		}
	end
	return parts
end

art.rising = perLevel(function(parts, level)
	for i, part in beside(({ 3, 6, 12 })[level], "oc-ember", 210, 2000, 31) do
		parts[i] = part
	end
end)
art.falling = beside(8, "oc-pk-flake", 0, 5200, 17)

art.arrow = drawing("0 0 12 24", '<path d="M12 1.500 2.100 10.500a2 2 0 0 0 0 3L12 22.500Z"/>')
art.shard = drawing("0 0 12 24", '<path class="oc-pk-lit" d="M12 1.500 1 12l11-2.500z"/><path d="M1 12l11-2.500V22.500z"/>')
art.wire = drawing(
	"0 0 264 18",
	'<path d="M0 9H112q5 0 6-3M264 9H152q-5 0-6 3"/>'
		.. '<path class="oc-pk-arc" d="M119 6l6 6 3-8 5 9 4-7 8 6"/>'
		.. '<path class="oc-pk-arc oc-pk-arc2" d="M119 6l5-3 4 8 6-9 3 9 8 1"/>'
)

art.shards = {}
do
	local r = seeded(37)
	for i = 1, 16 do
		local left = 100 * (i - 1 + r()) / 16
		local top = math.round(r() * 70)
		local dx = math.round(r() * 70 - 35)
		local dy = math.round(16 + r() * 40)
		local turn = math.round(r() * 520 - 260)
		art.shards[i] = table.freeze({
			class = "oc-shard",
			["--oc-l"] = percent(left),
			["--oc-t"] = top .. "%",
			["--oc-dx"] = dx .. "px",
			["--oc-dy"] = dy .. "px",
			["--oc-r"] = turn,
			["--oc-z"] = string.format("%.2f", 0.7 + r()),
		})
	end
end

-- ----------------------------------------------------------------- marks

art.wait = drawing(
	"0 0 16 16",
	'<circle cx="8" cy="8" r="7.5" fill="currentColor"/>'
		.. '<path class="oc-cut-s" d="M6.1 6.3a2 2 0 1 1 2.7 1.9c-.5.2-.8.5-.8 1.1" fill="none" stroke-width="1.5"'
		.. ' stroke-linecap="round"/><circle class="oc-cut-f" cx="8" cy="11.6" r=".95"/>'
)

art.err = drawing(
	"0 0 16 16",
	'<path d="M8 1.3c.65 0 1.2.34 1.52.9l5.7 9.9c.67 1.16-.16 2.6-1.5 2.6H2.3c-1.34 0-2.17-1.44-1.5-2.6l5.7-9.9'
		.. 'c.32-.56.87-.9 1.5-.9z" fill="currentColor"/><path class="oc-cut-s" d="M8 5.4v3.7" stroke-width="1.7"'
		.. ' stroke-linecap="round"/><circle class="oc-cut-f" cx="8" cy="11.7" r="1"/>'
)

art.check = drawing(
	"0 0 16 16",
	'<circle cx="8" cy="8" r="6" transform="rotate(-90 8 8)"/><path d="M5.2 8.3l2 2 3.7-4.3"/>',
	'fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"'
)

art.sparks = {}
for i = 1, 8 do
	art.sparks[i] = table.freeze({ class = "oc-spark", ["--oc-a"] = (i - 1) * 45 })
end

art.bg = icons.hourglass

art.flame = drawing(
	"0 0 24 24",
	'<path class="oc-flame-o" d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.07-2.14-.22-4.05 2-6 .5 2.5 2 4.9 4 6.5'
		.. 's3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.15.43-2.29 1-3a2.5 2.5 0 0 0 2.5 2.5z"/>'
		.. '<path class="oc-flame-n" d="M12 21a3.6 3.6 0 0 1-3.6-3.6c0-1.9 1.9-2.6 2.6-4.9 2.4 1.3 4.6 2.7 4.6 5'
		.. 'A3.6 3.6 0 0 1 12 21z"/>'
)

art.flake = icons.snowflake

-- The limit ring in a box of `size` px. Tern's 28 px picture sits inside the large one.
local rings = {}
function art.ring(size: number, filled: boolean): string
	local key = if filled then size else -size
	local svg = rings[key]
	if svg == nil then
		local box, r, width = 22, 8.5, 2.4
		if size > 24 then
			box, r, width = size, size / 2 - 1.25, 2
		end
		local at = string.format('cx="%g" cy="%g" r="%g"/>', box / 2, box / 2, r)
		svg = drawing(
			"0 0 " .. box .. " " .. box,
			'<circle class="oc-ring-t" ' .. at .. (if filled then '<circle class="oc-ring-v" ' .. at else ""),
			string.format('fill="none" stroke-width="%g"', width)
		)
		rings[key] = svg
	end
	return svg
end

-- The length of `pct` percent of that ring, in its own units.
function art.arc(size: number, pct: number): number
	local r = if size > 24 then size / 2 - 1.25 else 8.5
	return 2 * math.pi * r * math.clamp(pct, 0, 100) / 100
end

return art
