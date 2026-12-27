local dialog = {}

-- A modal box over the dimmed window. `fill(box)` draws it and returns the key focused first.
function dialog.modal(c, root, key: string, props, close: () -> (), fill)
	local k = c.k
	local layer = k.el(root, key, "div", {
		class = "oc-scrim",
		on = {
			dismiss = close,
			click = function(_, ev, node)
				if ev.target == node.key then
					close()
				end
			end,
		},
	})
	props["aria-modal"] = "true"
	local focus = fill(k.el(layer, "box", "div", props))
	local slot = k.slot(layer)
	if not slot.shown then
		slot.shown = true
		-- Not the kit's `layer` prop: it goes out before the children exist, and `focus` must name one.
		c.ui.layer(layer.key, "modal", { focus = focus })
	end
end

local function counted(c, key: string, n: number): string
	return c.t(if n == 1 then key .. ".one" else key, { n = n })
end

local KINDS = {
	close = function(c, chat)
		if chat and chat.st ~= "closed" then
			return {
				title = c.t("menu.ask.close"),
				text = c.t("menu.ask.close.text"),
				go = c.t("menu.ask.close.go"),
				bad = true,
				action = "close",
			}
		end
		return nil
	end,
	closeFrozen = function(c)
		local n = c.m.frozen
		if n > 0 then
			return {
				title = counted(c, "menu.ask.frozen", n),
				text = counted(c, "menu.ask.frozen.text", n),
				go = counted(c, "menu.ask.frozen.go", n),
				bad = true,
				action = "closeFrozen",
			}
		end
		return nil
	end,
	missing = function(c, chat)
		if chat and chat.missing then
			return {
				title = c.t("menu.ask.missing"),
				text = c.t("menu.ask.missing.text", { name = chat.pname or c.t("menu.ask.missing.folder") }),
				go = c.t("menu.ask.missing.go"),
				icon = "folder-search",
				action = "folder",
			}
		end
		return nil
	end,
}

function dialog.render(c, root)
	local s = c.s.dialog
	if not s then
		return
	end
	local k = c.k
	local function close()
		if c.s.dialog == s then
			c.set({ dialog = c.NIL })
		end
	end
	local ask = KINDS[s.kind](c, c.m.chats[s.id or ""])
	if not ask then
		-- What it asked about is gone, and a pass may not start another one.
		c.ui.after(1, close)
		return
	end
	local props = {
		class = "oc-dlg",
		role = "alertdialog",
		["aria-label"] = ask.title,
		["aria-description"] = ask.text,
	}
	dialog.modal(c, root, "dialog-" .. s.kind, props, close, function(box)
		k.el(box, "title", "div", { class = "oc-dlg-t", text = ask.title })
		k.el(box, "text", "div", { class = "oc-dlg-p", text = ask.text })
		local row = k.el(box, "row", "div", { class = "oc-dlg-b" })
		local cancel = k.el(row, "cancel", "button", {
			type = "button",
			class = "oc-btn",
			text = c.t("menu.cancel"),
			on = { click = close },
		})
		local go = k.el(row, "go", "button", {
			type = "button",
			class = if ask.bad then "oc-btn oc-bad" else "oc-btn",
			on = {
				click = function()
					close()
					if s.id then
						c.act(ask.action, s.id)
					else
						c.act(ask.action)
					end
				end,
			},
		})
		if ask.icon then
			c.icon(go, "icon", ask.icon)
		end
		k.el(go, "label", "span", { text = ask.go })
		return cancel.key
	end)
end

return dialog
