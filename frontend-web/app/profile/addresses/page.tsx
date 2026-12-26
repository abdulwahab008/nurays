'use client';

import { useEffect, useState, useCallback, useRef } from 'react';
import { loginUrlHere, safeNextPath } from '@/lib/auth-redirect';
import { useRouter } from 'next/navigation';
import dynamic from 'next/dynamic';
import { userProfileService, Address } from '@/lib/services/user-profile.service';
import { Button } from '@/components/ui/button';
import { LoadError } from '@/components/ui/LoadError';
import { StatusPill } from '@/components/ui/StatusPill';
import { useToast } from '@/components/ui/toast';
import { useDialogs } from '@/components/ui/Dialogs';
import { apiErrorMessage } from '@/lib/api-client';
import { useAuthStore, hasSession } from '@/lib/store/auth-store';
import { DashboardLayout } from '@/components/layout/DashboardShell';
import { useT } from '@/lib/i18n';
import { commonMessages } from '@/lib/i18n/messages/common';
import { accountMessages } from '@/lib/i18n/messages/account';
import { CITIES } from '@/lib/cities';
import { reverseGeocode, GeocodedPlace } from '@/lib/geocode';

function MapLoading() {
  const t = useT(accountMessages);
  return <p className="text-muted font-medium">{t('loadingMap')}</p>;
}

// Dynamically import the map component (no SSR)
const LocationMap = dynamic(() => import('@/components/ui/LocationMap'), {
  ssr: false,
  loading: () => (
    <div className="bg-raised rounded-xl flex items-center justify-center h-[300px]">
      <MapLoading />
    </div>
  ),
});

import {
  Home,
  Briefcase,
  MapPin,
  Check,
  Plus,
  Pencil,
  X,
  Navigation,
  Map as MapIcon,
  Star,
  Trash2,
} from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';

// Address type labels with icons (label is what the API stores; labelKey is what we show)
const addressTypes = [
  { id: 'home', label: 'Home', labelKey: 'type.home', icon: Home },
  { id: 'work', label: 'Work', labelKey: 'type.work', icon: Briefcase },
  { id: 'other', label: 'Other', labelKey: 'type.other', icon: MapPin },
] as const;

// Popular areas by city for quick selection
const popularAreasByCity: Record<string, string[]> = {
  'Karachi': [
    'DHA Phase 1', 'DHA Phase 2', 'DHA Phase 5', 'DHA Phase 6', 'DHA Phase 8',
    'Clifton', 'Gulshan-e-Iqbal', 'Gulistan-e-Johar', 'North Nazimabad', 'Nazimabad',
    'PECHS', 'Saddar', 'FB Area', 'Korangi', 'Malir', 'Bahria Town Karachi'
  ],
  'Lahore': [
    'DHA Phase 1', 'DHA Phase 2', 'DHA Phase 3', 'DHA Phase 4', 'DHA Phase 5', 'DHA Phase 6',
    'Gulberg', 'Model Town', 'Johar Town', 'Bahria Town', 'Garden Town', 'Faisal Town',
    'Allama Iqbal Town', 'Wapda Town', 'Valencia Town', 'Cantt', 'Mall Road', 'Liberty'
  ],
  'Islamabad': [
    'F-6', 'F-7', 'F-8', 'F-10', 'F-11', 'G-6', 'G-7', 'G-8', 'G-9', 'G-10', 'G-11',
    'I-8', 'I-9', 'I-10', 'E-7', 'E-11', 'Bahria Town', 'DHA Phase 1', 'DHA Phase 2', 'Blue Area'
  ],
  'Rawalpindi': [
    'Saddar', 'Bahria Town', 'DHA', 'Satellite Town', 'Commercial Market', 'Chaklala',
    'Westridge', 'Shamsabad', 'Adiala Road', 'Airport Housing Society'
  ],
};

// Get areas based on selected city
const getAreasForCity = (city: string): string[] => {
  return popularAreasByCity[city] || [];
};

/**
 * The address form with what the map said about a pin filled in; whatever it did not say stays as the person had it.
 * The postal code belongs to the pin, so a new answer replaces it, blank when the map gave none.
 */
function withPlace<T extends { city: string; area: string; addressLine1: string; houseNumber: string; postalCode: string; latitude: string; longitude: string }>(
  form: T,
  place: GeocodedPlace,
  lat: number,
  lng: number
): T {
  return {
    ...form,
    latitude: lat.toString(),
    longitude: lng.toString(),
    city: place.city || form.city,
    area: place.area || form.area,
    addressLine1: place.street || form.addressLine1,
    houseNumber: place.houseNumber || form.houseNumber,
    postalCode: place.fromService ? place.postalCode : form.postalCode,
  };
}

export default function AddressesPage() {
  const router = useRouter();
  const { isAuthenticated } = useAuthStore(useShallow((s) => ({ isAuthenticated: s.isAuthenticated })));
  const { showToast } = useToast();
  const { confirm: confirmDialog } = useDialogs();
  const t = useT(accountMessages);
  const tc = useT(commonMessages);
  // A saved label we know (Home/Work/Other) is shown in the current language; anything else as typed.
  const addressLabel = (label?: string | null) => {
    const known = addressTypes.find((a) => a.label.toLowerCase() === label?.toLowerCase() || a.id === label?.toLowerCase());
    return known ? t(known.labelKey) : label;
  };
  const [addresses, setAddresses] = useState<Address[]>([]);
  const [loading, setLoading] = useState(true);
  // Why the list could not be read; shown instead of "No addresses saved yet", which would be untrue.
  const [loadError, setLoadError] = useState<unknown>(null);
  const [showAddForm, setShowAddForm] = useState(false);
  const [editingAddress, setEditingAddress] = useState<Address | null>(null);
  const [showMap, setShowMap] = useState(false);
  const [detectingLocation, setDetectingLocation] = useState(false);
  const [mapCoords, setMapCoords] = useState({ lat: 24.8607, lng: 67.0011 }); // Karachi default
  const [searchSuggestions, setSearchSuggestions] = useState<string[]>([]);
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [pinMissing, setPinMissing] = useState(false);
  const pinRef = useRef<HTMLDivElement>(null);
  // Set when another screen (checkout) sent the person here to add or fix an address and wants them back after.
  const [nextPath, setNextPath] = useState<string | null>(null);
  // What the link asked for (a new address, or one to fix), done once the list is in.
  const requestedRef = useRef<{ open: boolean; editId: string | null } | null>(null);

  const [formData, setFormData] = useState({
    label: 'home',
    addressLine1: '',
    addressLine2: '',
    houseNumber: '',
    area: '',
    city: '',
    postalCode: '',
    landmark: '',
    isDefault: false,
    latitude: '',
    longitude: '',
  });


  const handleEditAddress = (address: Address) => {
    const typeId = addressTypes.find(a => a.label.toLowerCase() === address.label?.toLowerCase())?.id || 'other';
    setFormData({
      label: typeId,
      addressLine1: address.addressLine1 || '',
      addressLine2: address.addressLine2 || '',
      houseNumber: address.houseNumber || '',
      area: address.area || '',
      city: address.city || '',
      postalCode: address.postalCode || '',
      landmark: address.landmark || '',
      isDefault: address.isDefault || false,
      latitude: address.coordinates ? String(address.coordinates.latitude) : '',
      longitude: address.coordinates ? String(address.coordinates.longitude) : '',
    });
    setEditingAddress(address);
    setShowAddForm(true);
  };

  /** A fresh form; the first address someone saves is their default, so checkout picks it. */
  const openNewForm = (isFirst = addresses.length === 0) => {
    resetForm();
    setFormData((prev) => ({ ...prev, isDefault: isFirst }));
    setShowMap(true);
    setShowAddForm(true);
  };

  const resetForm = () => {
    setShowAddForm(false);
    setEditingAddress(null);
    setShowMap(false);
    setPinMissing(false);
    setFormData({
      label: 'home',
      addressLine1: '',
      addressLine2: '',
      houseNumber: '',
      area: '',
      city: '',
      postalCode: '',
      landmark: '',
      isDefault: false,
      latitude: '',
      longitude: '',
    });
  };

  const loadAddresses = async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const response = await userProfileService.getAddresses();
      setAddresses(response.data);
      const requested = requestedRef.current;
      requestedRef.current = null;
      const toEdit = requested?.editId ? response.data.find((a) => a.id === requested.editId) : undefined;
      if (toEdit) {
        handleEditAddress(toEdit);
        if (!toEdit.coordinates) setShowMap(true);
      } else if (requested?.open) {
        openNewForm(response.data.length === 0);
      }
    } catch (error) {
      console.error('Failed to load addresses:', error);
      setLoadError(error);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    setNextPath(safeNextPath(params.get('next')));
    requestedRef.current = { open: params.get('new') === '1', editId: params.get('edit') };
  }, []);

  useEffect(() => {
    // The saved session loads a moment after the page; a stored token means "signed in".
    if (!hasSession()) {
      router.replace(loginUrlHere());
      return;
    }
    loadAddresses();
  }, [isAuthenticated]);

  // Detect current location using GPS
  const detectCurrentLocation = useCallback(() => {
    if (!navigator.geolocation) {
      showToast(t('geoUnsupported'), 'error');
      return;
    }

    setDetectingLocation(true);
    showToast(t('detectingLocation'), 'info');
    
    navigator.geolocation.getCurrentPosition(
      async (position) => {
        const { latitude, longitude } = position.coords;
        
        // Update map coordinates to user's ACTUAL location
        setMapCoords({ lat: latitude, lng: longitude });
        
        // What the map says is at the pin; with no answer, the city the pin itself is in (or nothing)
        const place = await reverseGeocode(latitude, longitude);
        setFormData((prev) => withPlace(prev, place, latitude, longitude));
        setPinMissing(false);
        if (place.fromService) {
          showToast(place.city ? t('locationDetectedCity', { city: place.city }) : t('locationDetectedFill'), 'success');
        } else {
          showToast(place.city ? t('locationDetectedCityFill', { city: place.city }) : t('locationDetectedFill'), 'success');
        }

        setDetectingLocation(false);
        setShowMap(true); // Auto-open map centered on user's location
      },
      (error) => {
        console.error('Error getting location:', error);
        let errorMessage = t('locUnable');
        switch (error.code) {
          case error.PERMISSION_DENIED:
            errorMessage = t('locDenied');
            break;
          case error.POSITION_UNAVAILABLE:
            errorMessage = t('locUnavailable');
            break;
          case error.TIMEOUT:
            errorMessage = t('locTimeout');
            break;
        }
        showToast(errorMessage, 'error');
        setDetectingLocation(false);
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 }
    );
  }, [showToast, t]);

  // Handle area input with suggestions based on selected city
  const handleAreaChange = (value: string) => {
    setFormData({ ...formData, area: value });
    if (value.length > 0) {
      const cityAreas = getAreasForCity(formData.city);
      const filtered = cityAreas.filter(area => 
        area.toLowerCase().includes(value.toLowerCase())
      );
      setSearchSuggestions(filtered);
      setShowSuggestions(filtered.length > 0);
    } else {
      setShowSuggestions(false);
    }
  };

  const selectArea = (area: string) => {
    setFormData({ ...formData, area });
    setShowSuggestions(false);
  };

  const handleAddAddress = async (e: React.FormEvent) => {
    e.preventDefault();
    // Without a pin the rider only gets words, and the address cannot be matched to a community.
    if (!formData.latitude || !formData.longitude) {
      setPinMissing(true);
      setShowMap(true);
      pinRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
    try {
      const addressData = {
        label: addressTypes.find(a => a.id === formData.label)?.label || formData.label,
        addressLine1: formData.addressLine1,
        addressLine2: formData.addressLine2,
        houseNumber: formData.houseNumber,
        area: formData.area,
        city: formData.city,
        postalCode: formData.postalCode,
        landmark: formData.landmark,
        isDefault: formData.isDefault,
        // The map pin decides which community (and so which kitchens and fees) the
        // address belongs to; the server works the community out from it.
        ...(formData.latitude && formData.longitude
          ? { latitude: parseFloat(formData.latitude), longitude: parseFloat(formData.longitude) }
          : {}),
      };

      if (editingAddress) {
        await userProfileService.updateAddress(editingAddress.id, addressData);
        showToast(t('addressUpdated'), 'success');
      } else {
        await userProfileService.addAddress(addressData);
        showToast(t('addressAdded'), 'success');
      }

      if (nextPath) {
        router.replace(nextPath);
        return;
      }
      resetForm();
      loadAddresses();
    } catch (error) {
      showToast(apiErrorMessage(error, t('addressSaveFailed')), 'error');
    }
  };

  const handleDeleteAddress = async (addressId: string) => {
    if (!(await confirmDialog({ message: t('confirmDeleteAddress') }))) return;
    try {
      await userProfileService.deleteAddress(addressId);
      showToast(t('addressDeleted'), 'success');
      loadAddresses();
    } catch (error) {
      showToast(apiErrorMessage(error, t('addressDeleteFailed')), 'error');
    }
  };

  const handleSetDefault = async (addressId: string) => {
    try {
      await userProfileService.setDefaultAddress(addressId);
      showToast(t('defaultUpdated'), 'success');
      loadAddresses();
    } catch (error) {
      showToast(apiErrorMessage(error, t('updateFailed')), 'error');
    }
  };

  if (loading) {
    return (
      <DashboardLayout
        title={t('myAddresses')}
        subtitle={t('manageDeliveryAddresses')}
        userType="customer"
      >
        <div role="status" className="flex items-center justify-center gap-2 py-16 text-sm text-muted">
          <span className="w-4 h-4 border-2 border-brand border-t-transparent rounded-full animate-spin" aria-hidden />
          {t('loadingAddresses')}
        </div>
      </DashboardLayout>
    );
  }

  return (
    <DashboardLayout
      title={t('myAddresses')}
      subtitle={t('manageDeliveryLocations')}
      userType="customer"
    >
      {!showAddForm && addresses.length > 0 && (
        <div className="flex justify-end mb-4">
          <Button onClick={() => openNewForm()}>
            <Plus className="w-4 h-4" />
            {t('addNewAddress')}
          </Button>
        </div>
      )}

      {/* Add/Edit Address Form */}
      {showAddForm && (
        <div className="mb-8 rounded-[20px] border border-line bg-surface shadow-[var(--shadow-card)]">
          <div className="flex items-start justify-between gap-3 px-4 pt-4 sm:px-6 sm:pt-6">
            <div>
              <h2 className="text-xl font-semibold tracking-tight text-ink">{editingAddress ? t('editAddress') : t('addNewAddress')}</h2>
              <p className="text-sm text-muted">{t('fillLocationDetails')}</p>
            </div>
            <button
              type="button"
              onClick={resetForm}
              aria-label={tc('close')}
              className="size-11 shrink-0 rounded-xl text-muted hover:bg-raised hover:text-ink flex items-center justify-center transition-colors"
            >
              <X className="w-5 h-5" aria-hidden />
            </button>
          </div>

          <div className="p-4 sm:p-6">
            {/* Quick Location Options */}
            <div className="mb-6">
              <div ref={pinRef} className="mb-3">
                <p className="text-sm font-semibold text-ink">
                  {t('pinStepTitle')} <span className="text-red-700" aria-hidden>*</span>
                </p>
                <p className="text-xs text-muted mt-0.5">{t('pinStepHint')}</p>
                {pinMissing && !formData.latitude && (
                  <p role="alert" className="mt-2 text-sm font-medium text-red-700" data-testid="pin-error">
                    {t('pinRequired')}
                  </p>
                )}
              </div>
              <div className="flex flex-wrap gap-2">
                <Button type="button" variant="outline" onClick={detectCurrentLocation} disabled={detectingLocation} title={t('autoDetectGps')}>
                  {detectingLocation ? (
                    <span className="w-4 h-4 border-2 border-brand border-t-transparent rounded-full animate-spin" aria-hidden />
                  ) : (
                    <Navigation className="w-4 h-4" aria-hidden />
                  )}
                  {t('useCurrentLocation')}
                </Button>
                <Button type="button" variant="outline" onClick={() => setShowMap(!showMap)} aria-expanded={showMap}>
                  <MapIcon className="w-4 h-4" aria-hidden /> {t('pickFromMap')}
                </Button>
              </div>
            </div>

            {/* Map - FREE OpenStreetMap */}
            {showMap && (
              <div className="mb-6">
                <LocationMap
                  center={mapCoords}
                  markerPosition={formData.latitude ? { lat: parseFloat(formData.latitude), lng: parseFloat(formData.longitude) } : null}
                  onLocationSelect={async (coords) => {
                    setFormData(prev => ({
                      ...prev,
                      latitude: coords.lat.toString(),
                      longitude: coords.lng.toString(),
                    }));
                    setPinMissing(false);
                    setMapCoords({ lat: coords.lat, lng: coords.lng });
                    
                    const place = await reverseGeocode(coords.lat, coords.lng);
                    setFormData((prev) => withPlace(prev, place, coords.lat, coords.lng));
                    if (place.city) showToast(t('citySelected', { city: place.city }), 'success');
                  }}
                  height="300px"
                  draggable={true}
                />
                <div className="mt-3 flex items-center justify-between bg-raised rounded-xl p-3">
                  <div className="flex items-center gap-2 text-sm text-muted">
                    <MapPin className="w-4 h-4 text-brand-ink" />
                    {formData.latitude ? (
                      <span>{t('selectedLabel')} <span data-ltr>{parseFloat(formData.latitude).toFixed(4)}, {parseFloat(formData.longitude).toFixed(4)}</span></span>
                    ) : (
                      <span>{t('clickMapToSelect')}</span>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowMap(false)}
                    className="min-h-11 shrink-0 text-sm text-brand-ink font-semibold hover:underline flex items-center gap-1"
                  >
                    <Check className="w-4 h-4" /> {t('confirmLocation')}
                  </button>
                </div>
              </div>
            )}

            {/* Address Type Selection */}
            <div className="mb-6">
              <p className="text-sm font-semibold text-ink mb-2">{t('addressType')}</p>
              <div role="group" aria-label={t('addressType')} className="flex flex-wrap gap-2">
                {addressTypes.map((type) => {
                  const TypeIcon = type.icon;
                  const selected = formData.label === type.id;
                  return (
                    <button
                      key={type.id}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => setFormData({ ...formData, label: type.id })}
                      className={`inline-flex min-h-11 items-center gap-2 rounded-full border px-4 text-sm font-semibold transition-colors ${
                        selected ? 'border-brand bg-brand-soft text-brand-soft-ink' : 'border-line-strong text-ink hover:bg-raised'
                      }`}
                    >
                      <TypeIcon className="w-4 h-4" aria-hidden />
                      {t(type.labelKey)}
                    </button>
                  );
                })}
              </div>
            </div>

            <form onSubmit={handleAddAddress} className="space-y-5">
              {/* City & Area */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-semibold text-ink mb-2">
                    {t('city')} <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="text"
                    list="address-cities"
                    required
                    maxLength={100}
                    value={formData.city}
                    onChange={(e) => setFormData({ ...formData, city: e.target.value })}
                    placeholder={t('cityPlaceholder')}
                    className="w-full px-4 py-3 border border-line rounded-xl focus:ring-2 focus:ring-brand focus:border-brand transition-colors bg-surface"
                  />
                  <datalist id="address-cities">
                    {CITIES.map(city => (
                      <option key={city} value={city} />
                    ))}
                  </datalist>
                </div>
                
                <div className="relative">
                  <label className="block text-sm font-semibold text-ink mb-2">
                    {t('areaLocality')} <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="text"
                    value={formData.area}
                    onChange={(e) => handleAreaChange(e.target.value)}
                    onFocus={() => formData.area && setShowSuggestions(searchSuggestions.length > 0)}
                    onBlur={() => setTimeout(() => setShowSuggestions(false), 200)}
                    placeholder={t('areaLocalityPlaceholder')}
                    required
                    className="w-full px-4 py-3 border border-line rounded-xl focus:ring-2 focus:ring-brand focus:border-brand transition-colors"
                  />
                  {/* Area Suggestions Dropdown */}
                  {showSuggestions && (
                    <div className="absolute z-10 w-full mt-1 bg-surface border border-line rounded-xl shadow-[var(--shadow-hover)] max-h-48 overflow-auto">
                      {searchSuggestions.map((area) => (
                        <button
                          key={area}
                          type="button"
                          onClick={() => selectArea(area)}
                          className="w-full px-4 py-3 text-start hover:bg-brand-50 transition-colors flex items-center gap-2"
                        >
                          <MapPin className="w-4 h-4 text-muted shrink-0" />
                          <span className="text-ink">{area}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* Street Address */}
              <div>
                <label className="block text-sm font-semibold text-ink mb-2">
                  {t('streetAddress')} <span className="text-red-500">*</span>
                </label>
                <input
                  type="text"
                  value={formData.addressLine1}
                  onChange={(e) => setFormData({ ...formData, addressLine1: e.target.value })}
                  placeholder={t('streetAddressPlaceholder')}
                  required
                  className="w-full px-4 py-3 border border-line rounded-xl focus:ring-2 focus:ring-brand focus:border-brand transition-colors"
                />
              </div>

              {/* House number & Flat/Floor */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-semibold text-ink mb-2">
                    {t('houseNumber')}
                  </label>
                  <input
                    type="text"
                    value={formData.houseNumber}
                    onChange={(e) => setFormData({ ...formData, houseNumber: e.target.value })}
                    placeholder={t('houseNumberPlaceholder')}
                    maxLength={50}
                    className="w-full px-4 py-3 border border-line rounded-xl focus:ring-2 focus:ring-brand focus:border-brand transition-colors"
                  />
                </div>
                <div>
                  <label className="block text-sm font-semibold text-ink mb-2">
                    {t('flatFloor')}
                  </label>
                  <input
                    type="text"
                    value={formData.addressLine2}
                    onChange={(e) => setFormData({ ...formData, addressLine2: e.target.value })}
                    placeholder={t('flatFloorPlaceholder')}
                    className="w-full px-4 py-3 border border-line rounded-xl focus:ring-2 focus:ring-brand focus:border-brand transition-colors"
                  />
                </div>
              </div>

              {/* Landmark & Postal Code */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-semibold text-ink mb-2">
                    {t('nearbyLandmark')}
                  </label>
                  <input
                    type="text"
                    value={formData.landmark}
                    onChange={(e) => setFormData({ ...formData, landmark: e.target.value })}
                    placeholder={t('landmarkPlaceholder')}
                    className="w-full px-4 py-3 border border-line rounded-xl focus:ring-2 focus:ring-brand focus:border-brand transition-colors"
                  />
                </div>
                <div>
                  <label className="block text-sm font-semibold text-ink mb-2">
                    {t('postalCode')}
                  </label>
                  <input
                    type="text"
                    value={formData.postalCode}
                    onChange={(e) => setFormData({ ...formData, postalCode: e.target.value })}
                    placeholder={t('postalCodePlaceholder')}
                    className="w-full px-4 py-3 border border-line rounded-xl focus:ring-2 focus:ring-brand focus:border-brand transition-colors"
                  />
                </div>
              </div>

              {/* Set as Default */}
              <div className="flex items-center">
                <input
                  type="checkbox"
                  id="isDefault"
                  checked={formData.isDefault}
                  onChange={(e) => setFormData({ ...formData, isDefault: e.target.checked })}
                  className="w-5 h-5 text-brand-ink rounded border-line-strong focus:ring-brand cursor-pointer"
                />
                <label htmlFor="isDefault" className="ms-3 cursor-pointer">
                  <span className="font-semibold text-ink">{t('setDefaultDelivery')}</span>
                  <p className="text-muted text-sm">{t('autoSelectedCheckout')}</p>
                </label>
              </div>

              {/* Submit Buttons */}
              <div className="flex gap-3 pt-2">
                <Button type="button" variant="outline" onClick={resetForm} className="flex-1">
                  {tc('cancel')}
                </Button>
                <Button type="submit" className="flex-1">
                  {editingAddress ? t('updateAddress') : t('saveAddress')}
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Addresses List */}
      {loadError && addresses.length === 0 ? (
        <LoadError error={loadError} onRetry={loadAddresses} title={t('addressesLoadFailed')} />
      ) : addresses.length === 0 ? (
        showAddForm ? null : (
        <div className="py-10 text-center">
          <h2 className="text-xl font-semibold text-ink mb-2">{t('noAddresses')}</h2>
          <p className="text-sm text-muted mb-6 max-w-md mx-auto">{t('noAddressesDesc')}</p>
          <Button onClick={() => openNewForm()}>
            <Plus className="w-4 h-4" aria-hidden /> {t('addFirstAddress')}
          </Button>
        </div>
        )
      ) : (
        <section>
          <h2 className="mb-2 text-lg font-semibold tracking-tight text-ink">{t('savedAddressesCount', { count: addresses.length })}</h2>
          <ul className="divide-y divide-line border-y border-line">
            {addresses.map((address) => {
              const TypeIcon = (addressTypes.find((a) => a.id === address.label?.toLowerCase()) ?? addressTypes[2]).icon;
              return (
                <li key={address.id} className="flex flex-wrap items-start gap-x-3 gap-y-1 py-4">
                  <TypeIcon className="mt-0.5 w-5 h-5 shrink-0 text-muted" aria-hidden />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-base font-semibold text-ink capitalize">{addressLabel(address.label) || t('address')}</h3>
                      {address.isDefault && <StatusPill tone="good">{t('default')}</StatusPill>}
                    </div>
                    <p className="text-sm text-ink break-words"><bdi>{[address.houseNumber, address.addressLine1].filter(Boolean).join(', ')}</bdi></p>
                    {address.addressLine2 && <p className="text-sm text-muted">{address.addressLine2}</p>}
                    <p className="text-sm text-muted">{address.area}, {address.city}{address.postalCode ? ` ${address.postalCode}` : ''}</p>
                    {address.landmark && <p className="text-sm text-muted">{address.landmark}</p>}
                    {!address.coordinates && (
                      <button
                        type="button"
                        onClick={() => { handleEditAddress(address); setShowMap(true); }}
                        className="mt-1.5 inline-flex min-h-11 items-center rounded-full bg-accent-soft px-4 text-sm font-semibold text-accent-soft-ink"
                        data-testid="address-no-pin"
                      >
                        {t('noPinBadge')}
                      </button>
                    )}
                  </div>
                  <div className="ms-auto flex items-center">
                    {!address.isDefault && (
                      <button
                        type="button"
                        onClick={() => handleSetDefault(address.id)}
                        className="size-11 flex items-center justify-center rounded-xl text-muted hover:bg-raised hover:text-ink transition-colors"
                        title={t('setAsDefault')}
                        aria-label={t('setAsDefault')}
                      >
                        <Star className="w-4 h-4" aria-hidden />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => handleEditAddress(address)}
                      className="size-11 flex items-center justify-center rounded-xl text-muted hover:bg-raised hover:text-ink transition-colors"
                      title={tc('edit')}
                      aria-label={tc('edit')}
                    >
                      <Pencil className="w-4 h-4" aria-hidden />
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDeleteAddress(address.id)}
                      className="size-11 flex items-center justify-center rounded-xl text-muted hover:bg-red-50 hover:text-red-700 transition-colors"
                      title={tc('delete')}
                      aria-label={tc('delete')}
                    >
                      <Trash2 className="w-4 h-4" aria-hidden />
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      <section className="mt-10">
        <h2 className="text-base font-semibold text-ink">{t('tipsTitle')}</h2>
        <dl className="mt-3 grid grid-cols-1 md:grid-cols-3 gap-4 md:gap-8 text-sm">
          {([['tipLandmarks', 'tipLandmarksDesc'], ['tipPhone', 'tipPhoneDesc'], ['tipInstructions', 'tipInstructionsDesc']] as const).map(([title, text]) => (
            <div key={title}>
              <dt className="font-semibold text-ink">{t(title)}</dt>
              <dd className="text-muted">{t(text)}</dd>
            </div>
          ))}
        </dl>
      </section>
    </DashboardLayout>
  );
}
