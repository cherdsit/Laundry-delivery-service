# Rider follows the road (customer map)

**Why:** a rider drawn on a straight shop→home line cuts through buildings; customers should see the rider moving along real streets.

**Approved approach (user said "ตกลง"):** fetch the street route shop→home once per order from OSRM (OpenStreetMap routing), cache it, and move/draw everything along that polyline.

**Design**
- `routeFor(shop, home)` returns the cached route; a straight 2-point line immediately, replaced by the OSRM geometry when it arrives (maps re-snap the rider). Fetch failure or non-OK response keeps the straight line.
- GPS fixes are snapped onto the route (`snapTo`); the rider glides in distance-along-route space (`pointAt`), so it follows bends. Solid trail = road travelled so far (reversed when carrying laundry back); dashed flow and scooter heading follow the local road direction.
- Demo (mock) rider travels the same road route.

**Non-goals:** turn-by-turn, ETA from routing, rerouting when the rider leaves the road, offline route caching.

**Constraints / caveats:** the public OSRM server is a demo service (light use, no SLA) — change `ROUTE_URL` to a self-hosted or paid router for production. Artifact preview CSP may block the request, so it shows the straight-line fallback there.

**Alternatives considered:** other routing providers (OpenRouteService/Mapbox need API keys); a server-side route stored in Supabase (more moving parts, better for scale — later).
