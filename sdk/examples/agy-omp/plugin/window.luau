--!strict
-- Launches `agy-omp` (OMP-style Tern Surface Protocol UI for Google Antigravity)
-- in a new tab or split at the focused pane's working directory.

local function focused_cwd(cx: WindowCx): string?
	local id = cx.session:focused()
	if id == nil then
		return nil
	end
	for _, pane in cx.session:panes() do
		if pane.pane == id and pane.cwd ~= nil and pane.cwd ~= "" then
			return pane.cwd
		end
	end
	return nil
end

local function launch_agy_omp(cx: WindowCx, how: "tab" | "right", extra_args: string?)
	local cwd = focused_cwd(cx)
	local cmd = if extra_args ~= nil and extra_args ~= "" then "agy-omp " .. extra_args else "agy-omp"
	local spec: Launch = {
		cwd = cwd,
		command = cmd,
	}

	if how == "right" then
		local focused = cx.session:focused()
		if focused ~= nil then
			local pane = cx.layout:split(focused, "right", spec)
			if pane ~= nil then
				return
			end
		end
	end

	local pane = cx.layout:new_tab(spec)
	if pane == nil then
		cx:toast("error", "Antigravity OMP", "Could not open agy-omp pane")
	end
end

tern.command({
	id = "new_tab",
	title = "New Antigravity (OMP UI) tab",
	icon = "sparkle",
	group = "Antigravity OMP",
	run = function(cx)
		launch_agy_omp(cx, "tab", nil)
	end,
})

tern.command({
	id = "split_right",
	title = "Open Antigravity (OMP UI) beside",
	icon = "sparkle",
	group = "Antigravity OMP",
	run = function(cx)
		launch_agy_omp(cx, "right", nil)
	end,
})

tern.command({
	id = "continue_latest",
	title = "Continue latest Antigravity (OMP UI) session",
	icon = "history",
	group = "Antigravity OMP",
	run = function(cx)
		launch_agy_omp(cx, "tab", "--continue")
	end,
})

tern.command({
	id = "new_tab_full_permissions",
	title = "New Antigravity (OMP UI · Full Permissions) tab",
	icon = "bolt",
	group = "Antigravity OMP",
	run = function(cx)
		launch_agy_omp(cx, "tab", "--dangerously-skip-permissions")
	end,
})

tern.command({
	id = "split_right_full_permissions",
	title = "Open Antigravity (OMP UI · Full Permissions) beside",
	icon = "bolt",
	group = "Antigravity OMP",
	run = function(cx)
		launch_agy_omp(cx, "right", "--dangerously-skip-permissions")
	end,
})
