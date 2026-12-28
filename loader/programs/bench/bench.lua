-- Recursion, tables, strings, sorting and floating point in the interpreter.
local function fib(n) if n < 2 then return n end return fib(n - 1) + fib(n - 2) end

local function queens(n)
  local count, cols, d1, d2 = 0, {}, {}, {}
  local function place(row)
    if row > n then count = count + 1 return end
    for c = 1, n do
      if not cols[c] and not d1[row + c] and not d2[row - c + n] then
        cols[c], d1[row + c], d2[row - c + n] = true, true, true
        place(row + 1)
        cols[c], d1[row + c], d2[row - c + n] = false, false, false
      end
    end
  end
  place(1)
  return count
end

local function words()
  local seen, seed = {}, 7
  for i = 1, 6000 do
    seed = (seed * 16807) % 2147483647
    local key = string.format("k%d", seed % 997)
    seen[key] = (seen[key] or 0) + 1
  end
  local list = {}
  for key, n in pairs(seen) do list[#list + 1] = key .. ":" .. n end
  table.sort(list)
  return #list, #table.concat(list, ",")
end

local function mandel(size)
  local inside = 0
  for y = 0, size - 1 do
    for x = 0, size - 1 do
      local cr, ci, zr, zi, i = 2.0 * x / size - 1.5, 2.0 * y / size - 1.0, 0.0, 0.0, 0
      while i < 50 and zr * zr + zi * zi < 4.0 do
        zr, zi, i = zr * zr - zi * zi + cr, 2.0 * zr * zi + ci, i + 1
      end
      if i == 50 then inside = inside + 1 end
    end
  end
  return inside
end

print("lua", fib(26), queens(7), words(), mandel(110))
