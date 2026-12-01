-- Healing is a client-side native; the server only decides that it happens (the item was spent).
RegisterNetEvent('lua-shop:heal', function(amount)
  local ped = PlayerPedId()
  SetEntityHealth(ped, math.min(GetEntityMaxHealth(ped), GetEntityHealth(ped) + amount))
end)
