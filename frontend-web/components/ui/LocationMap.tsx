'use client';

import { MAP_TILE_URL, MAP_ATTRIBUTION, MAP_MAX_ZOOM } from '@/lib/map-config';
import 'leaflet/dist/leaflet.css';
import markerIcon from 'leaflet/dist/images/marker-icon.png';
import markerIcon2x from 'leaflet/dist/images/marker-icon-2x.png';
import markerShadow from 'leaflet/dist/images/marker-shadow.png';

import { useEffect, useRef, useState, useCallback } from 'react';
import type * as Leaflet from 'leaflet';
import dynamic from 'next/dynamic';
import { Search, Navigation, MapPin, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useT } from '@/lib/i18n';
import { commonMessages } from '@/lib/i18n/messages/common';
import { accountMessages } from '@/lib/i18n/messages/account';

export interface LocationMapProps {
  center?: { lat: number; lng: number };
  zoom?: number;
  onLocationSelect?: (coords: { lat: number; lng: number; address?: string }) => void;
  markerPosition?: { lat: number; lng: number } | null;
  radiusKm?: number | null;
  height?: string;
  draggable?: boolean;
  /** No pin or radius until a place is picked (markerPosition null): a pin at the default centre would look like a choice. */
  hidePinUntilPicked?: boolean;
  /** The map's own "Detect my location" button; off where the form around it already has one. */
  showLocate?: boolean;
}

const PAKISTAN_CITIES = [
  { name: 'Lahore', lat: 31.5204, lng: 74.3587 },
  { name: 'Askari 11', lat: 31.4720, lng: 74.4530 },
  { name: 'Karachi', lat: 24.8607, lng: 67.0011 },
  { name: 'Islamabad', lat: 33.6844, lng: 73.0479 },
  { name: 'Rawalpindi', lat: 33.5651, lng: 73.0169 },
];

function LocationMapInner({
  center = { lat: 31.5204, lng: 74.3587 }, // Default Lahore
  zoom = 13,
  onLocationSelect,
  markerPosition,
  radiusKm = null,
  height = '320px',
  draggable = true,
  hidePinUntilPicked = false,
  showLocate = true,
}: LocationMapProps) {
  const t = useT(accountMessages);
  const tc = useT(commonMessages);
  const mapRef = useRef<HTMLDivElement>(null);
  const mapInstanceRef = useRef<Leaflet.Map | null>(null);
  const markerRef = useRef<Leaflet.Marker | null>(null);
  const circleRef = useRef<Leaflet.Circle | null>(null);
  const LRef = useRef<typeof Leaflet | null>(null);

  const [isLoaded, setIsLoaded] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [isSearching, setIsSearching] = useState(false);
  const [locating, setLocating] = useState(false);
  const [locateFailed, setLocateFailed] = useState(false);
  const [currentCoords, setCurrentCoords] = useState<{ lat: number; lng: number } | null>(
    markerPosition ?? null
  );

  // Initialize Leaflet Map
  useEffect(() => {
    if (typeof window === 'undefined') return;

    let isMounted = true;

    const initMap = async () => {
      try {
        const L = (await import('leaflet')).default;

        if (!isMounted || !mapRef.current) return;

        // Marker images come from our own build, not a CDN (works offline, no third party).
        delete (L.Icon.Default.prototype as unknown as { _getIconUrl?: unknown })._getIconUrl;
        L.Icon.Default.mergeOptions({
          iconRetinaUrl: markerIcon2x.src,
          iconUrl: markerIcon.src,
          shadowUrl: markerShadow.src,
        });

        if (!mapInstanceRef.current && mapRef.current) {
          const initialPos = markerPosition || center;
          const map = L.map(mapRef.current, {
            center: [initialPos.lat, initialPos.lng],
            zoom,
            zoomControl: false,
          });

          // Add clean zoom control top-right
          L.control.zoom({ position: 'topright' }).addTo(map);

          // Tile Layer: OpenStreetMap with clean styling
L.tileLayer(MAP_TILE_URL, { attribution: MAP_ATTRIBUTION, maxZoom: MAP_MAX_ZOOM }).addTo(map);

          // Minimalist custom pin
          const pinIcon = L.divIcon({
            className: 'custom-pin',
            html: `
              <div style="position: relative; width: 34px; height: 34px; display: flex; align-items: center; justify-content: center;">
                <div style="position: absolute; width: 34px; height: 34px; background: rgba(65, 218, 199, 0.2); border-radius: 50%; animation: ping 2s cubic-bezier(0, 0, 0.2, 1) infinite;"></div>
                <div style="width: 28px; height: 28px; background: #0A7A6E; border: 2.5px solid white; border-radius: 50% 50% 50% 0; transform: rotate(-45deg); box-shadow: 0 4px 10px rgba(0,0,0,0.3); display: flex; align-items: center; justify-content: center;">
                  <div style="width: 8px; height: 8px; background: white; border-radius: 50%; transform: rotate(45deg);"></div>
                </div>
              </div>
            `,
            iconSize: [34, 34],
            iconAnchor: [17, 30],
          });

          const marker = L.marker([initialPos.lat, initialPos.lng], {
            icon: pinIcon,
            draggable,
          });
          if (!hidePinUntilPicked || markerPosition) marker.addTo(map);

          marker.on('dragend', () => {
            const pos = marker.getLatLng();
            setCurrentCoords({ lat: pos.lat, lng: pos.lng });
            setLocateFailed(false);
            onLocationSelect?.({ lat: pos.lat, lng: pos.lng });
          });

          map.on('click', (e: Leaflet.LeafletMouseEvent) => {
            marker.setLatLng(e.latlng);
            if (!map.hasLayer(marker)) marker.addTo(map);
            setCurrentCoords({ lat: e.latlng.lat, lng: e.latlng.lng });
            setLocateFailed(false);
            onLocationSelect?.({ lat: e.latlng.lat, lng: e.latlng.lng });
          });

          mapInstanceRef.current = map;
          markerRef.current = marker;
          LRef.current = L;

          // Crucial: Invalidate size after layout completes to avoid blank/grey tiles
          setTimeout(() => {
            map.invalidateSize();
          }, 200);
        }

        setIsLoaded(true);
      } catch (err) {
        console.error('Failed to init Leaflet map:', err);
      }
    };

    initMap();

    // ResizeObserver to automatically resize map when container dimensions change
    let resizeObserver: ResizeObserver | null = null;
    if (mapRef.current) {
      resizeObserver = new ResizeObserver(() => {
        if (mapInstanceRef.current) {
          mapInstanceRef.current.invalidateSize();
        }
      });
      resizeObserver.observe(mapRef.current);
    }

    return () => {
      isMounted = false;
      if (resizeObserver) resizeObserver.disconnect();
      if (circleRef.current && mapInstanceRef.current) {
        mapInstanceRef.current.removeLayer(circleRef.current);
        circleRef.current = null;
      }
      if (mapInstanceRef.current) {
        mapInstanceRef.current.remove();
        mapInstanceRef.current = null;
        markerRef.current = null;
        LRef.current = null;
      }
    };
  }, []);

  // Update marker position when external markerPosition changes
  useEffect(() => {
    if (markerRef.current && markerPosition) {
      markerRef.current.setLatLng([markerPosition.lat, markerPosition.lng]);
      if (mapInstanceRef.current && !mapInstanceRef.current.hasLayer(markerRef.current)) markerRef.current.addTo(mapInstanceRef.current);
      mapInstanceRef.current?.panTo([markerPosition.lat, markerPosition.lng]);
      setCurrentCoords(markerPosition);
    }
  }, [markerPosition]);

  // Radius circle
  useEffect(() => {
    if (!isLoaded || !mapInstanceRef.current || !LRef.current) return;
    const map = mapInstanceRef.current;
    const L = LRef.current;
    const pos = markerPosition ?? currentCoords ?? (hidePinUntilPicked ? null : center);

    if (circleRef.current) {
      map.removeLayer(circleRef.current);
      circleRef.current = null;
    }

    if (radiusKm != null && radiusKm > 0 && pos) {
      const circle = L.circle([pos.lat, pos.lng], {
        radius: radiusKm * 1000,
        color: '#12998B',
        fillColor: '#12998B',
        fillOpacity: 0.15,
        weight: 2,
      }).addTo(map);
      circleRef.current = circle;
    }
  }, [isLoaded, markerPosition, currentCoords, center, radiusKm, hidePinUntilPicked]);

  // Jump to specific coordinates
  const jumpTo = useCallback((lat: number, lng: number, zoomLevel = 15, address?: string) => {
    if (!mapInstanceRef.current || !markerRef.current) return;
    mapInstanceRef.current.flyTo([lat, lng], zoomLevel, { duration: 1.2 });
    markerRef.current.setLatLng([lat, lng]);
    if (!mapInstanceRef.current.hasLayer(markerRef.current)) markerRef.current.addTo(mapInstanceRef.current);
    setCurrentCoords({ lat, lng });
    setLocateFailed(false);
    onLocationSelect?.({ lat, lng, address });
  }, [onLocationSelect]);

  // Handle Geolocation: the device's own position, or a plain message when it gives none
  const handleLocateMe = async () => {
    setLocating(true);

    const tryBrowserGps = (): Promise<{ lat: number; lng: number } | null> => {
      return new Promise((resolve) => {
        if (typeof window === 'undefined' || !navigator.geolocation) {
          resolve(null);
          return;
        }

        let resolved = false;
        const timer = setTimeout(() => {
          if (!resolved) {
            resolved = true;
            resolve(null);
          }
        }, 4000);

        navigator.geolocation.getCurrentPosition(
          (pos) => {
            if (!resolved) {
              resolved = true;
              clearTimeout(timer);
              resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude });
            }
          },
          () => {
            if (!resolved) {
              resolved = true;
              clearTimeout(timer);
              resolve(null);
            }
          },
          { enableHighAccuracy: false, timeout: 3500, maximumAge: 60000 }
        );
      });
    };

    try {
      const browserCoords = await tryBrowserGps();
      if (browserCoords) {
        jumpTo(browserCoords.lat, browserCoords.lng, 16);
        return;
      }
      // No position from the device: the map stays where it is and says so. (It used to ask ip-api.com, over plain HTTP,
      // where the visitor's address was, and otherwise jumped to Lahore as if that were their location.)
      setLocateFailed(true);
    } catch (err) {
      console.warn('Locate me failed:', err);
      setLocateFailed(true);
    } finally {
      setLocating(false);
    }
  };

  // Search Address / Society
  const handleSearch = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const query = searchQuery.trim();
    if (!query) return;

    setIsSearching(true);
    try {
      const res = await fetch(`/api/geocode/search?q=${encodeURIComponent(query)}`);
      const data = await res.json();
      if (Array.isArray(data) && data.length > 0) {
        const lat = parseFloat(data[0].lat);
        const lng = parseFloat(data[0].lon);
        const displayName = data[0].display_name;
        jumpTo(lat, lng, 15, displayName);
      }
    } catch (err) {
      console.warn('Geocoding search failed:', err);
    } finally {
      setIsSearching(false);
    }
  };

  return (
    <div className="relative rounded-2xl overflow-hidden border border-line bg-surface pointer-coarse:[&_.leaflet-bar_a]:size-11! pointer-coarse:[&_.leaflet-bar_a]:leading-11!">
      <div className="p-3 bg-surface border-b border-line space-y-2.5">
        <div className="flex items-center gap-2">
          <div className="flex-1 min-w-0 relative">
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  handleSearch();
                }
              }}
              placeholder={t('mapSearchPlaceholder')}
              aria-label={t('mapSearchPlaceholder')}
              className="w-full min-h-11 ps-9 pe-3 rounded-xl border border-line-strong bg-surface text-sm text-ink placeholder:text-muted/70 focus:outline-none focus:ring-3 focus:ring-brand/30 focus:border-brand-600"
            />
            <Search className="w-4 h-4 text-muted absolute start-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          </div>
          <Button
            type="button"
            onClick={() => handleSearch()}
            disabled={isSearching || !searchQuery.trim()}
            className="px-4 shrink-0"
          >
            {isSearching ? <Loader2 className="w-4 h-4 animate-spin" /> : tc('search')}
          </Button>
        </div>

        <div className="flex items-center gap-2">
          <div className="flex-1 min-w-0 flex items-center gap-1.5 overflow-x-auto [scrollbar-width:none]">
            {PAKISTAN_CITIES.map((c) => (
              <button
                key={c.name}
                type="button"
                onClick={() => jumpTo(c.lat, c.lng, c.name === 'Askari 11' ? 16 : 13)}
                className="min-h-9 pointer-coarse:min-h-11 px-3 rounded-full bg-raised hover:bg-line text-ink text-xs font-medium transition-colors shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-brand/40"
              >
                {c.name}
              </button>
            ))}
          </div>
          {showLocate && <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={handleLocateMe}
            disabled={locating}
            className="shrink-0 px-3 font-medium"
          >
            {locating ? <Loader2 className="w-4 h-4 animate-spin" /> : <Navigation className="w-4 h-4" />}
            {t('detectMyLocation')}
          </Button>}
        </div>
      </div>

      <div ref={mapRef} style={{ height, width: '100%' }} className="z-0" />

      {!isLoaded && (
        <div className="absolute inset-0 bg-raised flex items-center justify-center z-10">
          <div className="flex items-center gap-2 text-sm text-muted">
            <Loader2 className="w-4 h-4 animate-spin text-brand-ink" />
            <span>{t('loadingMap')}</span>
          </div>
        </div>
      )}

      <div className="px-3 py-2 bg-surface border-t border-line flex items-center justify-between gap-3 text-xs text-muted">
        <span className="flex items-center gap-1.5 min-w-0">
          <MapPin className="w-3.5 h-3.5 text-brand-ink shrink-0" />
          <span role={locateFailed ? 'status' : undefined}>{locateFailed ? t('locateFailed') : t('mapHint')}</span>
        </span>
        {currentCoords && (
          <span className="font-mono text-ink bg-raised px-2 py-0.5 rounded-full shrink-0 tabular-nums" data-ltr>
            {currentCoords.lat.toFixed(4)}, {currentCoords.lng.toFixed(4)}
          </span>
        )}
      </div>
    </div>
  );
}

function MapLoadingText() {
  const t = useT(accountMessages);
  return <span>{t('loadingMap')}</span>;
}

const LocationMap = dynamic(() => Promise.resolve(LocationMapInner), {
  ssr: false,
  loading: () => (
    <div className="bg-raised rounded-2xl flex items-center justify-center border border-line" style={{ height: '300px' }}>
      <div className="flex items-center gap-2 text-sm text-muted">
        <Loader2 className="w-4 h-4 animate-spin" />
        <MapLoadingText />
      </div>
    </div>
  ),
});

export default LocationMap;
