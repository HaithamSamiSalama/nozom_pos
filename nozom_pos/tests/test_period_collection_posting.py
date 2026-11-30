import unittest
from nozom_pos.api.period_collection_posting import (
    assert_enabled, validate_request_id, validate_opening, verify_payment_entry, validate_idempotent_replay)


class PostingGuardTests(unittest.TestCase):
    def test_disabled_by_default(self):
        with self.assertRaisesRegex(ValueError, 'PRIOR_COLLECTIONS_DISABLED'):
            assert_enabled(enabled=False, schema_present=True, authorized=True)

    def test_schema_required(self):
        with self.assertRaisesRegex(ValueError, 'COLLECTION_SCHEMA_NOT_MIGRATED'):
            assert_enabled(enabled=True, schema_present=False, authorized=True)

    def test_authorization_required(self):
        with self.assertRaisesRegex(ValueError, 'COLLECTION_PERMISSION_DENIED'):
            assert_enabled(enabled=True, schema_present=True, authorized=False)

    def test_valid_request(self):
        self.assertEqual(validate_request_id('ab123456789012345678'), 'ab123456789012345678')

    def test_short_request_denied(self):
        with self.assertRaisesRegex(ValueError, 'INVALID_REQUEST_ID'):
            validate_request_id('123')

    def test_injection_request_denied(self):
        with self.assertRaisesRegex(ValueError, 'INVALID_REQUEST_ID'):
            validate_request_id('test;DROP_TABLE;--')

    def test_session_valid(self):
        validate_opening({'docstatus':1,'status':'Open','user':'a','company':'C','pos_profile':'P'},
                         user='a',company='C',pos_profile='P')

    def test_closed_session_denied(self):
        with self.assertRaisesRegex(ValueError, 'COLLECTING_OPENING_NOT_OPEN'):
            validate_opening({'docstatus':1,'status':'Closed'},user='a',company='C',pos_profile='P')

    def test_other_cashier_denied(self):
        with self.assertRaisesRegex(ValueError, 'COLLECTING_SESSION_MISMATCH'):
            validate_opening({'docstatus':1,'status':'Open','user':'a','company':'C','pos_profile':'P'},
                             user='b',company='C',pos_profile='P')

    def test_profile_mismatch(self):
        with self.assertRaisesRegex(ValueError, 'COLLECTING_PROFILE_MISMATCH'):
            validate_opening({'docstatus':1,'status':'Open','user':'a','company':'C','pos_profile':'P'},
                             user='a',company='C',pos_profile='X')

    def test_replay_payload_mismatch(self):
        with self.assertRaisesRegex(ValueError, 'REQUEST_ID_PAYLOAD_MISMATCH'):
            validate_idempotent_replay({'name':'C1','status':'Posted','payment_entry':'PE1',
                                        'source_pos_invoice':'POS1','collecting_pos_opening_entry':'O1',
                                        'mode_of_payment':'Cash','amount':10},
                                       pos_invoice='POS1', collecting_opening='O1',
                                       mode_of_payment='Card', amount=10)

    def test_replay_original_payload(self):
        result = validate_idempotent_replay({'name':'C1','status':'Posted','payment_entry':'PE1',
                                            'source_pos_invoice':'POS1','collecting_pos_opening_entry':'O1',
                                            'mode_of_payment':'Cash','amount':10},
                                           pos_invoice='POS1', collecting_opening='O1',
                                           mode_of_payment='Cash', amount=10)
        self.assertTrue(result['idempotent_replay'])

    def pe(self, **changes):
        pe={'docstatus':1,'payment_type':'Receive','party_type':'Customer','party':'c',
            'company':'C','mode_of_payment':'Cash',
            'references':[{'reference_doctype':'Sales Invoice','reference_name':'SI-1','allocated_amount':12}]}
        pe.update(changes)
        return pe

    def check_pe(self, pe):
        return verify_payment_entry(pe,invoice='SI-1',company='C',customer='c',
                                    mode='Cash',amount=12,precision=2)

    def test_valid_pe(self):
        self.assertIsNone(self.check_pe(self.pe()))

    def test_draft_pe_denied(self):
        with self.assertRaisesRegex(ValueError, 'PAYMENT_ENTRY_NOT_SUBMITTED'):
            self.check_pe(self.pe(docstatus=0))

    def test_other_customer_denied(self):
        with self.assertRaisesRegex(ValueError, 'PAYMENT_PARTY_OR_MODE_MISMATCH'):
            self.check_pe(self.pe(party='other'))

    def test_wrong_mode_denied(self):
        with self.assertRaisesRegex(ValueError, 'PAYMENT_PARTY_OR_MODE_MISMATCH'):
            self.check_pe(self.pe(mode_of_payment='Card'))

    def test_extra_invoice_denied(self):
        with self.assertRaisesRegex(ValueError, 'PAYMENT_ALLOCATION_MISMATCH'):
            self.check_pe(self.pe(references=[]))

    def test_wrong_amount_denied(self):
        with self.assertRaisesRegex(ValueError, 'PAYMENT_ALLOCATION_MISMATCH'):
            self.check_pe(self.pe(references=[{'reference_doctype':'Sales Invoice',
                                              'reference_name':'SI-1','allocated_amount':11.99}]))

    def test_duplicate_reference_denied(self):
        with self.assertRaisesRegex(ValueError, 'PAYMENT_ALLOCATION_MISMATCH'):
            self.check_pe(self.pe(references=[{'reference_doctype':'Sales Invoice','reference_name':'SI-1',
                                               'allocated_amount':12}]*2))

if __name__=='__main__': unittest.main()
