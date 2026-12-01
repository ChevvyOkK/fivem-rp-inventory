-- A shop in Lua on top of fivem-rp-inventory (items) and fivem-rp-economy (money): shows that the
-- TypeScript resources are usable from any FiveM runtime through exports.
-- Prices live on the server: the client says what it wants to buy, never what it costs.
local INVENTORY = 'fivem-rp-inventory'
local ECONOMY = 'fivem-rp-economy'

local PRICES = {
  water = 15,
  sandwich = 30,
  bandage = 75,
}
local MAX_PER_PURCHASE = 10

local function notify(src, text)
  TriggerClientEvent('chat:addMessage', src, { args = { 'Магазин', text } })
end

RegisterCommand('buy', function(source, args)
  -- source 0 is the server console, which has no money or inventory.
  if source == 0 then
    return
  end

  local item = args[1]
  local count = tonumber(args[2] or '1')
  local price = item and PRICES[item]
  if not price or not count or count < 1 or count > MAX_PER_PURCHASE or count % 1 ~= 0 then
    notify(source, ('/buy [water|sandwich|bandage] [1-%d]'):format(MAX_PER_PURCHASE))
    return
  end
  local total = price * count

  -- Cheap early answer, so the usual refusal doesn't cost the player money at all.
  -- It is advisory: the AddItem call below is what really decides.
  exports[INVENTORY]:CanCarry(source, item, count, function(check)
    if not check.ok or not check.value then
      notify(source, 'В инвентаре не хватит места или веса')
      return
    end

    exports[ECONOMY]:removeMoney(source, 'cash', total, 'shop_buy', function(paid)
      if not paid.ok then
        notify(source, ('Не хватает наличных: нужно $%d'):format(total))
        return
      end

      -- A reason (lower_snake_case) is required: it ends up in inventory_log next to the change.
      exports[INVENTORY]:AddItem(source, item, count, nil, 'shop_buy', function(added)
        if added.ok then
          notify(source, ('Куплено: %s × %d за $%d'):format(item, count, total))
        else
          -- Two resources, two transactions: this refund is a compensation, not an atomic rollback.
          exports[ECONOMY]:addMoney(source, 'cash', total, 'shop_refund', function() end)
          notify(source, 'Покупка не прошла, деньги возвращены: ' .. added.error)
        end
      end)
    end)
  end)
end, false)

-- Using an item is announced by the inventory (after it checked the player owns it and spent it);
-- what the item does is up to the resource that knows: here, a bandage heals on the client.
AddEventHandler('rp-inventory:used', function(src, item, slot, metadata)
  if item == 'bandage' then
    TriggerClientEvent('lua-shop:heal', src, 25)
    notify(src, 'Вы перевязали раны')
  end
end)
